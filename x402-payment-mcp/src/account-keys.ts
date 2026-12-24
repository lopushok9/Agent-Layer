import { randomUUID } from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse,
  type AuthenticationResponseJSON } from "@simplewebauthn/server";
import type { Config } from "./config.js";
import { InvitationUnavailable, type Store } from "./store.js";
import { allowed } from "./access.js";
import { asyncRoute, withinOAuthLimits } from "./oauth.js";
import { parseCredential, verifyNewKey, passkeyBrowserScript } from "./passkeys.js";
import { randomToken, sha256 } from "./security.js";

type Session = { user_id:string; label:string };
type Context = {
  session: (req:Request,store:Store)=>Promise<Session|null>;
  hash: (req:Request)=>string|null;
  cookie: (req:Request,name:string)=>string;
  establish: (req:Request,res:Response,user:string)=>Promise<void>;
};
type Link = { provider:"google"|"github"; subject:string };
const binding = "__Host-account-key";
const options = { httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:300000 } as const;

export function accountKeys(router:Router, config:Config, store:Store, ctx:Context) {
  const origin = new URL(config.issuer).origin, rpID=config.passkeyRpId;
  async function issue(req:Request,res:Response,purpose:"signup"|"login"|"verify"|"add"|"link",
    user?:string, inviteHash?:string, link?:Link) {
    const id=randomUUID(), secret=randomToken();
    const existing = user ? (await store.passkeyIds(user)).map(x=>({id:x.id})) : [];
    const name="AgentLayer "+id.slice(0,8);
    const publicKey = purpose==="signup" || purpose==="add"
      ? await generateRegistrationOptions({rpID,rpName:"AgentLayer",userName:name,userDisplayName:name,
          attestationType:"none",authenticatorSelection:{residentKey:"required",userVerification:"required"},
          supportedAlgorithmIDs:[-7,-257],excludeCredentials:existing})
      : await generateAuthenticationOptions({rpID,userVerification:"required",
          ...(user ? {allowCredentials:existing} : {})});
    await store.pool.query(`INSERT INTO account_key_flows
      (id,purpose,challenge,binding_hash,session_hash,invite_hash,provider,subject)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id,purpose,publicKey.challenge,sha256(secret),user ? ctx.hash(req) : null,inviteHash,link?.provider,link?.subject]);
    res.cookie(binding,secret,options);
    return {challenge_id:id,options:publicKey};
  }

  const fail=(res:Response,error_description:string)=>res.status(400).json({error_description});
  const expired="This request expired. Please start again.";
  const invalid="This invitation is invalid or no longer available.";
  router.post("/account/key/:step",express.json({limit:"24kb"}),asyncRoute(async(req,res)=>{
    res.set("Cache-Control","no-store");
    if (req.get("origin")!==origin) return res.sendStatus(403);
    if (!await withinOAuthLimits(req,store,"account_key",60,600,3000)) return res.status(429).json({error_description:"Please try again later."});
    const body=req.body ?? {};
    if (req.params.step==="options") {
      if (body.action==="login") return res.json(await issue(req,res,"login"));
      if (body.action==="signup" && config.ACCESS_MODE==="invite_only") {
        if (typeof body.code!=="string" || !/^[\w-]{32}$/.test(body.code)) return fail(res,"Enter your invitation code first.");
        const hash=sha256(body.code);
        if (!(await store.pool.query("SELECT 1 FROM invites WHERE code_hash=$1 AND revoked_at IS NULL AND expires_at>now() AND uses<max_uses",[hash])).rowCount)
          return fail(res,invalid);
        return res.json(await issue(req,res,"signup",undefined,hash));
      }
      if (body.action==="verify") {
        const current=await ctx.session(req,store);
        if (!current || !await allowed(config,store,current.user_id)) return fail(res,expired);
        return res.json(await issue(req,res,"verify",current.user_id));
      }
      return fail(res,"Action unavailable.");
    }
    const key=parseCredential(body.credential), secret=ctx.cookie(req,binding);
    if (req.params.step!=="finish" || !secret || !key || typeof body.challenge_id!=="string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(body.challenge_id)) return fail(res,expired);
    const flow=(await store.pool.query(`DELETE FROM account_key_flows
      WHERE id=$1 AND binding_hash=$2 AND expires_at>now()
      AND (session_hash IS NULL OR session_hash=$3) RETURNING *`,
      [body.challenge_id,sha256(secret),ctx.hash(req)])).rows[0];
    if (!flow) return fail(res,expired);
    const current=flow.session_hash ? await ctx.session(req,store) : null;
    if (flow.session_hash && (!current || !await allowed(config,store,current.user_id))) return fail(res,expired);
    const rejected="Passkey verification failed. Please try again.";
    if (flow.purpose==="signup" || flow.purpose==="add") {
      if (flow.purpose==="signup" && config.ACCESS_MODE!=="invite_only") return fail(res,invalid);
      const saved=await verifyNewKey(config,key,flow.challenge);
      if (!saved) return fail(res,rejected);
      try {
        const user=await store.savePasskey(saved,current?.user_id,flow.invite_hash ?? undefined);
        if (!current) await ctx.establish(req,res,user);
      } catch (e) {
        if (e instanceof InvitationUnavailable) return fail(res,invalid);
        if ((e as {code?:string}).code==="23505") return fail(res,"This passkey already exists. Try signing in.");
        throw e;
      }
    } else {
      const stored=await store.passkeyCredential(key.id);
      if (!stored || (current && stored.userId!==current.user_id) || !await allowed(config,store,stored.userId)) return fail(res,rejected);
      const result=await verifyAuthenticationResponse({response:key as unknown as AuthenticationResponseJSON,
        expectedChallenge:flow.challenge,expectedOrigin:origin,expectedRPID:rpID,
        credential:{id:stored.id,publicKey:Uint8Array.from(stored.publicKey),counter:stored.counter},
        requireUserVerification:true}).catch(()=>null);
      if (!result?.verified) return fail(res,rejected);
      await store.markPasskeyUsed(stored.id,result.authenticationInfo.newCounter,result.authenticationInfo.credentialBackedUp);
      if (flow.purpose==="login") await ctx.establish(req,res,stored.userId);
      else if (flow.purpose==="verify") return res.json({next:await issue(req,res,"add",stored.userId)});
      else if (flow.purpose==="link") {
        const linked=await store.pool.query(`INSERT INTO oauth_identities(provider,provider_subject,user_id)
          SELECT $1,$2,user_id FROM browser_sessions WHERE token_hash=$3 AND user_id=$4 AND expires_at>now()
          ON CONFLICT DO NOTHING`,[flow.provider,flow.subject,flow.session_hash,stored.userId]);
        if (!linked.rowCount) return fail(res,"This identity is already in use or the session expired. No accounts were merged.");
      } else return fail(res,expired);
    }
    res.clearCookie(binding,{path:"/",secure:true,httpOnly:true,sameSite:"lax"});
    return res.json({ok:true});
  }));
  return (req:Request,res:Response,user:string,link:Link)=>issue(req,res,"link",user,undefined,link);
}

export const keyStatus='<p role="status" id="key-status"></p>';
export function keyScript(linkOptions?:unknown) {
  return passkeyBrowserScript()+`
let pending=${JSON.stringify(linkOptions ?? null).replaceAll("<","\\u003c")};
document.querySelectorAll("[data-key]").forEach(function(button){
  button.onclick=async function(){
    const status=document.getElementById("key-status"), action=button.dataset.key;
    button.disabled=true;
    try {
      status.textContent="Waiting for your passkey…";
      const result=await passkey({account:true,action,mode:action==="signup"||action==="add"?"register":"login",
        code:document.getElementById("code")?.value.trim()},pending);
      const response=await fetch("/account/key/finish",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(result)});
      const data=await response.json();
      if(!response.ok)throw new Error(data.error_description||"Please try again.");
      if(data.next){
        pending=data.next;button.dataset.key="add";button.textContent="Save a second passkey";
        status.textContent="Verified. Choose another device or password manager for your backup.";
      } else location.replace(action==="add"||action==="link"?"/account?settings=backup":"/account");
    } catch(e){status.textContent=passkeyError(e);}
    finally{button.disabled=false;}
  };
});`;
}
