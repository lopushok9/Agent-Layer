import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { allowed, redeem } from "../src/access.js";
import { createTokenVerifier } from "../src/auth.js";
import type { Config } from "../src/config.js";
import { oauthRouter } from "../src/oauth.js";
import { randomToken, sha256, type TokenService } from "../src/security.js";
import { Store } from "../src/store.js";

const url = process.env.TEST_DATABASE_URL;
const issuer = "https://wallet.example";
const config = { ACCESS_MODE:"invite_only",issuer,resource:issuer+"/mcp",GITHUB_CLIENT_ID:"id",
  GITHUB_CLIENT_SECRET:"secret",GOOGLE_CLIENT_ID:"id",GOOGLE_CLIENT_SECRET:"secret",AUTH_CODE_TTL_SECONDS:300 } as Config;
async function invite(db:Store,uses=1) {
  const code = randomToken(24);
  await db.pool.query("INSERT INTO invites(id,code_hash,note,max_uses,expires_at) VALUES ($1,$2,'test',$3,now()+interval '1 hour')",
    [randomUUID(),sha256(code),uses]);
  return code;
}

test("restricted access fails closed for both bearer formats without membership",async()=>{
  const tokens = { verifyAccessToken:async()=>({userId:"user",scopes:[]}) } as unknown as TokenService;
  const store = { verifyPersonalToken:async()=>({userId:"user",scope:"x402:pay",expiresAt:new Date()}) } as unknown as Store;
  const verifier = createTokenVerifier(config,tokens,store);
  for (const token of ["jwt","alx402_personal"]) await assert.rejects(verifier.verifyAccessToken(token));
});

test("Postgres: parallel first logins share an identity and public enrollment survives cutover", {skip:!url}, async t=>{
  const db = new Store(url!,true);
  t.after(()=>db.close());
  await db.migrate();
  const subject = randomUUID();
  const users = await Promise.all(Array.from({length:5},()=>db.upsertIdentity("google",subject,null,null)));
  assert.equal(new Set(users).size,1);
  assert.equal(await allowed(config,db,users[0]!),true);
});

test("Postgres: concurrent claims, repeat redemption, expiration and revocation", {skip:!url}, async t=>{
  const db = new Store(url!);
  t.after(()=>db.close());
  await db.migrate();
  const users = await Promise.all([1,2,3].map(()=>db.upsertIdentity("github",randomUUID(),null,null)));
  const hash = sha256(await invite(db));
  const results = await Promise.all(users.map(user=>redeem(db.pool,user,hash)));
  assert.equal(results.filter(Boolean).length,1);
  const user = users[results.indexOf(false)]!;
  for (const update of ["revoked_at=now()","expires_at=now()"]) {
    const bad = sha256(await invite(db));
    await db.pool.query("UPDATE invites SET "+update+" WHERE code_hash=$1",[bad]);
    assert.equal(await redeem(db.pool,user,bad),false);
  }
  const multi = sha256(await invite(db,2));
  assert.deepEqual(await Promise.all([redeem(db.pool,user,multi),redeem(db.pool,user,multi)]),[true,true]);
  assert.equal((await db.pool.query("SELECT uses FROM invites WHERE code_hash=$1",[multi])).rows[0].uses,1);
  assert.equal(await allowed({...config,ACCESS_MODE:"closed"},db,user),true);
});

test("Postgres: browser-bound invitation, MCP consent, manual redemption and logout",{skip:!url}, async t=>{
  const db = new Store(url!);
  t.after(()=>db.close());
  await db.migrate();
  const app = express();
  const cfg = {...config,REFRESH_TOKEN_TTL_SECONDS:3600,ACCESS_TOKEN_TTL_SECONDS:900};
  app.use(express.urlencoded({extended:false}),oauthRouter(cfg,db,{accessToken:async()=>"access"} as unknown as TokenService));
  const server = app.listen(0,"127.0.0.1");
  t.after(()=>{server.close();});
  await new Promise(resolve=>server.once("listening",resolve));
  const base = "http://127.0.0.1:"+(server.address() as AddressInfo).port;
  const native = globalThis.fetch;
  const id = randomUUID();
  t.mock.method(globalThis,"fetch",async(input:string)=>{
    const u = new URL(input);
    if (u.hostname==="api.github.com") return Response.json({id,email:"member@example.org"});
    if (u.hostname==="openidconnect.googleapis.com") return Response.json({sub:id,email:"member@example.org"});
    assert.ok(["github.com","oauth2.googleapis.com"].includes(u.hostname));
    return Response.json({access_token:"test"});
  });
  const call = (path:string,cookie="",data?:Record<string,string>,origin=issuer)=>native(base+path,{
    redirect:"manual",headers:{cookie,origin},...(data ? {method:"POST",body:new URLSearchParams(data)}:{})
  });
  const cookie = (r:Response,name:string)=>r.headers.getSetCookie().find(s=>s.startsWith(name+"=")&&!s.startsWith(name+"=;"))!.split(";")[0]!;
  const location = (r:Response)=>r.headers.get("location")!;
  const code = await invite(db);
  const landing = await call("/");
  assert.equal(landing.headers.get("referrer-policy"),"same-origin");
  const page = await landing.text();
  assert.doesNotMatch(page,/Private beta/i);
  assert.match(page,/Invitation code/);
  assert.equal((await call("/account/start","",{provider:"github",code},"https://other.example")).status,403);
  const start = await call("/account/start","",{provider:"github",code});
  const provider = new URL(location(start));
  assert.equal(provider.searchParams.get("redirect_uri"),issuer+"/auth/github/callback");
  assert.ok(!location(start).includes(code));
  const callback = "/auth/github/callback?code=test&state="+provider.searchParams.get("state");
  assert.equal((await call(callback)).status,400);
  const binding = cookie(start,"__Host-wallet-login");
  const signed = await call(callback,binding);
  assert.equal(signed.status,303);
  assert.equal((await call(callback,binding)).status,400);
  const session = cookie(signed,"__Host-wallet-session");
  const home=await (await call(location(signed),session)).text();
  assert.match(home,/Copy MCP URL/);
  assert.doesNotMatch(home,/<h2[^>]*>Terminal/i);
  assert.match(home,/data-copy="claude"[\s\S]*<p class="hint">Paste the command into your terminal\.<\/p>/);
  assert.doesNotMatch(home,/<details class="setup"/);
  for (const id of ["codex","claude"]) {
    assert.ok(home.includes(`<code hidden id="${id}">`));
    assert.ok(home.includes(`data-copy="${id}"`));
  }
  assert.ok(home.includes(`codex mcp add x402-agent-layer-tech --url ${issuer}/mcp</code>`));
  assert.ok(home.includes(`claude mcp add --transport http agentlayer-x402 ${issuer}/mcp</code>`));
  assert.ok(!home.includes(code));
  const redirect = "https://client.example/callback";
  const client = await db.registerClient("Agent",[redirect]);
  const authorize = "/oauth/authorize?"+new URLSearchParams({client_id:client.clientId,redirect_uri:redirect,
    state:"opaque",code_challenge:sha256("a".repeat(48)),code_challenge_method:"S256",response_type:"code",scope:"wallet:transact"});
  const consent = await (await call(authorize,session)).text();
  assert.match(consent,/Allow wallet access/);
  assert.match(consent,/member@example.org/);
  assert.doesNotMatch(consent,/passkey-add/);
  const consent_token = consent.match(/name="consent_token" value="([^"]+)"/)![1]!;
  for (const wrong of ["", "__Host-wallet-session="+randomToken()]) {
    assert.equal((await call("/oauth/consent",wrong,{decision:"allow",consent_token})).status,400);
  }
  const approved = await call("/oauth/consent",session,{decision:"allow",consent_token});
  assert.equal(new URL(location(approved)).searchParams.get("state"),"opaque");
  const exchange = {grant_type:"authorization_code",code:consent_token,client_id:client.clientId,
    redirect_uri:redirect,code_verifier:"a".repeat(48)};
  const issued = await (await call("/oauth/token","",exchange)).json() as {refresh_token:string;scope:string};
  assert.equal(issued.scope,"wallet:transact");
  assert.equal((await call("/oauth/token","",exchange)).status,400);
  const refresh = {client_id:client.clientId,grant_type:"refresh_token",refresh_token:issued.refresh_token};
  assert.equal((await call("/oauth/token","",refresh)).status,200);
  const stale = (await (await call(authorize,session)).text()).match(/name="consent_token" value="([^"]+)"/)![1]!;
  assert.equal((await call("/account/logout",session,{})).status,303);
  assert.equal((await call("/oauth/consent",session,{decision:"allow",consent_token:stale})).status,400);
  const login = await (await call(authorize,session)).text();
  assert.match(login,/Continue with Google/);
  const google = await call(login.match(/href="(\/auth\/google\/start[^"]+)"/)![1]!);
  const state = new URL(location(google)).searchParams.get("state");
  const other = await call("/auth/google/callback?code=test&state="+state,cookie(google,"__Host-wallet-login"));
  const otherSession = cookie(other,"__Host-wallet-session");
  const form = await (await call(location(other),otherSession)).text();
  assert.match(form,/Invitation required/);
  const loginId = form.match(/name="login" value="([^"]+)"/)![1]!;
  const account = form.match(/name="account" value="([^"]+)"/)![1]!;
  const data = {login:loginId,account,code:await invite(db)};
  const denied = await db.createRefreshToken(account,client.clientId,"x402:pay",3600);
  assert.equal((await call("/oauth/token","",{...refresh,refresh_token:denied})).status,400);
  assert.equal((await call("/auth/passkey/options","",{mode:"register"})).status,403);
  cfg.ACCESS_MODE="closed";
  assert.equal((await call("/account/redeem",otherSession,data)).status,403);
  cfg.ACCESS_MODE="invite_only";
  assert.match(await (await call("/account/redeem",otherSession,data)).text(),/Allow wallet access/);
});
