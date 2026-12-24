import type { Request, Response, Router } from "express";
import type { Config } from "./config.js";
import type { Store, LoginState } from "./store.js";
import { allowed, redeem } from "./access.js";
import { randomToken, sha256 } from "./security.js";
import { asyncRoute, brand, html, pageStyles, providerAuthorizationUrl, secureHtml, withinOAuthLimits } from "./oauth.js";

type Provider = "google" | "github";
type Consent = (res: Response, state: LoginState, user: string, label: string, binding: string) => Promise<unknown>;
const sessionName = "__Host-wallet-session";
const bindingName = "__Host-wallet-login";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;
const month = 30 * 86400_000;
const codePattern = /^[A-Za-z0-9_-]{32}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function cookie(req: Request, name: string) {
  return req.headers.cookie?.split(/;\s*/).find(x => x.startsWith(name+"="))?.slice(name.length+1) || "";
}

export function browserSessionHash(req: Request) {
  const token = cookie(req,sessionName);
  return token ? sha256(token) : null;
}

async function session(req: Request, store: Store) {
  const token = cookie(req,sessionName);
  if (!token) return null;
  const result = await store.pool.query<{user_id:string;label:string}>(`
    SELECT s.user_id, coalesce(u.email,u.display_name,u.id::text) AS label
    FROM browser_sessions s JOIN users u ON u.id=s.user_id
    WHERE token_hash=$1 AND expires_at>now()`, [sha256(token)]);
  return result.rows[0] ?? null;
}

async function signOut(req: Request, res: Response, store: Store) {
  const old = cookie(req,sessionName);
  if (old) await store.pool.query("DELETE FROM browser_sessions WHERE token_hash=$1", [sha256(old)]);
  res.clearCookie(sessionName,cookieOptions);
}

function page(res: Response, title: string, body: string, script = "") {
  const nonce = randomToken(16);
  return secureHtml(res,nonce,"'self' https://accounts.google.com https://github.com").set("Referrer-Policy","same-origin").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(title)} · AgentLayer</title><style>${pageStyles()}
input,code.endpoint{font:14px monospace;display:block;padding:14px;border:1px solid #ddd;border-radius:12px;width:100%;margin:12px 0;overflow-wrap:anywhere}
button{cursor:pointer}main{min-width:0;overflow-wrap:anywhere}.actions button{width:100%}
</style></head><body><main>${brand()}<div class="eyebrow">Private beta</div><h1>${html(title)}</h1>
${body}</main><script nonce="${nonce}">${script}</script></body></html>`);
}

const codeInput = '<label>Invitation code<input id="code" name="code" autocomplete="off" spellcheck="false" maxlength="32" pattern="[A-Za-z0-9_\\-]{32}"></label>';
const logout = '<form action="/account/logout" method="post"><button class="linkish">Sign out</button></form>';
function login(res: Response, config: Config) {
  const invite = config.ACCESS_MODE === "invite_only";
  return page(res,"A wallet for your AI agent.",`
    <p class="intro">${invite ? "Enter your invitation or leave the field blank if you already have access." : "Registration is closed. Existing members can sign in."}</p>
    <form method="post" action="/account/start">${invite ? codeInput : ""}
    <div class="actions">
    ${config.GOOGLE_CLIENT_ID ? '<button class="action primary" name="provider" value="google">Continue with Google</button>' : ""}
    ${config.GITHUB_CLIENT_ID ? '<button class="action" name="provider" value="github">Continue with GitHub</button>' : ""}
    </div></form>`, `const code=document.getElementById("code");
    if(code && location.hash){code.value=location.hash.slice(1);history.replaceState(null,"",location.pathname)}`);
}

function restart(res: Response) {
  return page(res.status(400),"Sign-in expired",'<p>Restart the connection from your agent or <a href="/">sign in again</a>.</p>');
}

export function browserAccess(router: Router, config: Config, store: Store, consent: Consent) {
  async function resume(req: Request, res: Response, loginId: string | null, failed=false) {
    const current = await session(req,store);
    if (!current) return false;
    const {user_id:user,label} = current;
    const account = `<p class="intro">Signed in as ${html(label)}</p>`;
    if (!await allowed(config,store,user)) {
      if (config.ACCESS_MODE === "closed") return page(res.status(403),"Registration is closed",account+logout);
      return page(res,"Invitation required",account + `
        ${failed ? '<p role="alert">This invitation is invalid or no longer available.</p>' : ""}
        <form method="post" action="/account/redeem">
        <input type="hidden" name="login" value="${html(loginId ?? "")}">
        <input type="hidden" name="account" value="${html(user)}">
        ${codeInput}<button class="action primary">Activate access</button></form>` + logout);
    }
    if (!loginId) return page(res,"You're in.",account+`
      <p>Add this MCP server to your agent, then confirm access in this browser.</p>
      <code class="endpoint" id="url">${html(config.resource)}</code>
      <button class="action primary" id="copy">Copy MCP URL</button>`+logout,
      `document.querySelector("#copy").onclick=async function(){try{await navigator.clipboard.writeText(document.querySelector("#url").textContent);this.textContent="Copied"}catch{this.textContent="Select and copy the URL above"}}`);
    const state = await store.consumeLoginState(loginId);
    if (!state) return restart(res);
    await consent(res,state,user,label,browserSessionHash(req)!);
    return true;
  }

  async function start(req: Request,res: Response, provider: Provider, loginId: string|null, code="") {
    if (!await withinOAuthLimits(req,store,"browser_login",30,600,2000)) return res.sendStatus(429);
    const state = "browser_"+randomToken(), binding = randomToken();
    await store.pool.query(`INSERT INTO browser_logins(state_hash,binding_hash,provider,invite_hash,login_id)
      VALUES ($1,$2,$3,$4,$5)`, [sha256(state),sha256(binding),provider,code ? sha256(code) : null,loginId]);
    res.cookie(bindingName,binding,{...cookieOptions,maxAge:600000});
    return res.set("Cache-Control","no-store").redirect(303,providerAuthorizationUrl(provider,state,config));
  }

  async function callback(req: Request,res: Response,provider: Provider,identity:()=>Promise<string>) {
    const binding = cookie(req,bindingName);
    if (!binding) return restart(res);
    const flow = (await store.pool.query(`DELETE FROM browser_logins
      WHERE state_hash=$1 AND binding_hash=$2 AND provider=$3 AND expires_at>now()
      RETURNING invite_hash,login_id`,[sha256(String(req.query.state)),sha256(binding),provider])).rows[0];
    if (!flow || req.query.error || !req.query.code) return restart(res);
    res.clearCookie(bindingName,cookieOptions);
    const user = await identity();
    const attempted = config.ACCESS_MODE==="invite_only" && !!flow.invite_hash;
    const failed = attempted && !await redeem(store.pool,user,flow.invite_hash);
    await signOut(req,res,store);
    const token = randomToken();
    await store.pool.query(`INSERT INTO browser_sessions(token_hash,user_id,expires_at)
      VALUES ($1,$2,now()+interval '30 days')`,[sha256(token),user]);
    res.cookie(sessionName,token,{...cookieOptions,maxAge:month});
    // Read the new session on a fresh GET, keeping provider codes out of the page URL.
    const params = new URLSearchParams();
    if (flow.login_id) params.set("login",flow.login_id);
    if (failed) params.set("retry","1");
    return res.set("Cache-Control","no-store").redirect(303,"/account?"+params);
  }

  router.get("/",asyncRoute(async(req,res)=>await resume(req,res,null) || login(res,config)));
  router.get("/invite",(_req,res)=>{login(res,config);});
  router.get("/account",asyncRoute(async(req,res)=>{
    const id = String(req.query.login ?? "");
    if (id && !uuid.test(id)) return restart(res);
    return await resume(req,res,id || null,req.query.retry==="1") || restart(res);
  }));
  router.post("/account/:action",asyncRoute(async(req,res)=>{
    if (req.get("origin") !== new URL(config.issuer).origin) return res.sendStatus(403);
    if (req.params.action==="logout") {
      res.clearCookie(bindingName,cookieOptions);
      await signOut(req,res,store);
      return res.redirect(303,"/");
    }
    const code = typeof req.body?.code==="string" ? req.body.code.trim() : "";
    if (code && !codePattern.test(code)) return res.sendStatus(400);
    if (req.params.action==="start") {
      const provider = req.body?.provider;
      if (!(provider==="google" && config.GOOGLE_CLIENT_ID || provider==="github" && config.GITHUB_CLIENT_ID)) return res.sendStatus(400);
      return start(req,res,provider,null,code);
    }
    if (req.params.action!=="redeem" || config.ACCESS_MODE!=="invite_only") return res.sendStatus(403);
    if (!await withinOAuthLimits(req,store,"redeem",20,600,2000)) return res.sendStatus(429);
    const current = await session(req,store);
    const id = String(req.body?.login ?? "");
    if (!current || current.user_id!==req.body?.account || (id && !uuid.test(id))) return restart(res);
    const ok = !!code && await redeem(store.pool,current.user_id,sha256(code));
    return await resume(req,res,id || null,!ok) || restart(res);
  }));
  return { resume, start, callback };
}
