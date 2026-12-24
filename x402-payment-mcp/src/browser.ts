import { accountKeys, keyScript, keyStatus } from "./account-keys.js";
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
    SELECT s.user_id, coalesce(u.email,u.display_name,'AgentLayer ' || left(u.id::text,8)) AS label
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
.setup{margin-top:22px;border-top:1px solid #e5e5e5;padding-top:16px}
.setup summary{cursor:pointer;font-size:14px;font-weight:500}
.setup section{margin-top:16px}
.setup h2{display:flex;align-items:center;justify-content:space-between;font-size:14px;margin:0}
.setup button{font:inherit;font-weight:400;color:#404040;background:none;border:0;text-decoration:underline;text-underline-offset:3px;padding:8px}
.setup code{display:block;background:#efefed;border-radius:10px;padding:12px;font:13px/1.55 monospace;overflow-wrap:anywhere;user-select:all}
.setup p{font-size:13px;color:#525252;margin:8px 0}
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
    ${invite ? '<button type="button" class="action primary" data-key="signup">Create account with a passkey</button>' : ""}
    <button type="button" class="action" data-key="login">Sign in with a passkey</button>
    ${keyStatus}
    ${config.GOOGLE_CLIENT_ID ? '<button class="action" name="provider" value="google">Continue with Google</button>' : ""}
    ${config.GITHUB_CLIENT_ID ? '<button class="action" name="provider" value="github">Continue with GitHub</button>' : ""}
    </div></form>`, keyScript()+`const code=document.getElementById("code");
    if(code && location.hash){code.value=location.hash.slice(1);history.replaceState(null,"",location.pathname)}`);
}

function cliSetup(resource:string) {
  // Keep the copied command on one line even when it wraps on mobile.
  const url = /^[a-zA-Z0-9:/._-]+$/.test(resource) ? resource : "'"+resource.replaceAll("'","'\\''")+"'";
  const clients = [
    ["codex","Codex CLI",`codex mcp add x402-agent-layer-tech --url ${url}`,
      "Follow the browser prompt. If it doesn’t open, run codex mcp login x402-agent-layer-tech."],
    ["claude","Claude Code CLI",`claude mcp add --transport http agentlayer-x402 ${url}`,
      "Run this in your project. Open Claude Code there, type /mcp and select agentlayer-x402 to authenticate."]
  ] as const;
  return `<details class="setup"><summary>Connect from the terminal</summary>
    ${clients.map(([id,title,command,hint])=>`<section>
      <h2>${title}<button type="button" data-copy="${id}" aria-label="Copy ${title} command">Copy</button></h2>
      <code id="${id}">${html(command)}</code><p>${hint}</p>
    </section>`).join("")}</details>`;
}

const copyScript = `
document.querySelectorAll("[data-copy]").forEach(function(button){
  const original=button.textContent;
  let timer;
  button.onclick=async function(){
    const target=document.getElementById(button.dataset.copy);
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(target.textContent);
      button.textContent="Copied";
    } catch {
      const range=document.createRange();
      range.selectNodeContents(target);
      const selection=window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent="Copy manually";
    }
    timer=setTimeout(function(){button.textContent=original},2400);
  };
});`;

function restart(res: Response) {
  return page(res.status(400),"Sign-in expired",'<p>Restart the connection from your agent or <a href="/">sign in again</a>.</p>');
}

export function browserAccess(router: Router, config: Config, store: Store, consent: Consent) {
  async function establish(req:Request,res:Response,user:string) {
    await signOut(req,res,store);
    const token = randomToken();
    await store.pool.query(`INSERT INTO browser_sessions(token_hash,user_id,expires_at)
      VALUES ($1,$2,now()+interval '30 days')`,[sha256(token),user]);
    res.cookie(sessionName,token,{...cookieOptions,maxAge:month});
  }
  const linkOptions=accountKeys(router,config,store,{session,hash:browserSessionHash,cookie,establish});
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
    if (!loginId) {
      const identities=(await store.pool.query<{provider:string}>("SELECT provider FROM oauth_identities WHERE user_id=$1",[user])).rows.map(x=>x.provider);
      const count=identities.filter(p=>p==="passkey").length;
      const backup=count ? `<details ${req.query.settings==="backup"?"open":""} style="margin-top:24px"><summary style="cursor:pointer">Backup sign-in methods (optional)</summary>
        <p>Keep access if you lose this passkey. Each linked method can sign in to this wallet.</p>
        <p>Passkeys: ${count} ${identities.includes("google")?" · Google linked":""} ${identities.includes("github")?" · GitHub linked":""}</p>
        <button class="action" data-key="verify">Add another passkey</button>${keyStatus}
        <form method="post" action="/account/link"><div class="actions">
        ${config.GOOGLE_CLIENT_ID&&!identities.includes("google")?'<button class="action" name="provider" value="google">Link Google</button>':""}
        ${config.GITHUB_CLIENT_ID&&!identities.includes("github")?'<button class="action" name="provider" value="github">Link GitHub</button>':""}
        </div></form></details>` : "";
      return page(res,"You're in.",account+`
      <p>Add this MCP server to your agent, then confirm access in this browser.</p>
      <code class="endpoint" id="url">${html(config.resource)}</code>
      <button class="action primary" id="copy" data-copy="url">Copy MCP URL</button>`+
      cliSetup(config.resource)+backup+logout,keyScript()+copyScript);
    }
    const state = await store.consumeLoginState(loginId);
    if (!state) return restart(res);
    await consent(res,state,user,label,browserSessionHash(req)!);
    return true;
  }

  async function start(req: Request,res: Response, provider: Provider, loginId: string|null, code="", linkSession:string|null=null) {
    if (!await withinOAuthLimits(req,store,"browser_login",30,600,2000)) return res.sendStatus(429);
    const state = "browser_"+randomToken(), binding = randomToken();
    await store.pool.query(`INSERT INTO browser_logins(state_hash,binding_hash,provider,invite_hash,login_id,link_session)
      VALUES ($1,$2,$3,$4,$5,$6)`, [sha256(state),sha256(binding),provider,code ? sha256(code) : null,loginId,linkSession]);
    res.cookie(bindingName,binding,{...cookieOptions,maxAge:600000});
    return res.set("Cache-Control","no-store").redirect(303,providerAuthorizationUrl(provider,state,config));
  }

  async function callback(req: Request,res: Response,provider: Provider,profile:()=>Promise<{subject:string;name:string|null;email:string|null}>) {
    const binding = cookie(req,bindingName);
    if (!binding) return restart(res);
    const flow = (await store.pool.query(`DELETE FROM browser_logins
      WHERE state_hash=$1 AND binding_hash=$2 AND provider=$3 AND expires_at>now()
      RETURNING invite_hash,login_id,link_session`,[sha256(String(req.query.state)),sha256(binding),provider])).rows[0];
    if (!flow || req.query.error || !req.query.code) return restart(res);
    res.clearCookie(bindingName,cookieOptions);
    const p = await profile();
    if (flow.link_session) {
      const current = await session(req,store);
      if (!current || browserSessionHash(req)!==flow.link_session || !await allowed(config,store,current.user_id)) return restart(res);
      const opts=await linkOptions(req,res,current.user_id,{provider,subject:p.subject});
      return page(res,"Confirm backup sign-in",`
        <p>Allow ${provider==="google"?"Google":"GitHub"} account <strong>${html(p.email || p.name || p.subject)}</strong> (ID ${html(p.subject)})
        to sign in to wallet account ${html(current.label)}. Confirm with your existing passkey.</p>
        <button class="action primary" data-key="link">Confirm with passkey</button>${keyStatus}
        <a href="/account">Cancel</a>`,keyScript(opts));
    }
    const user = await store.upsertIdentity(provider,p.subject,p.name,p.email);
    const attempted = config.ACCESS_MODE==="invite_only" && !!flow.invite_hash;
    const failed = attempted && !await redeem(store.pool,user,flow.invite_hash);
    await establish(req,res,user);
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
    if (req.params.action==="start" || req.params.action==="link") {
      const provider = req.body?.provider;
      if (!(provider==="google" && config.GOOGLE_CLIENT_ID || provider==="github" && config.GITHUB_CLIENT_ID)) return res.sendStatus(400);
      if (req.params.action==="link") {
        const current = await session(req,store);
        if (!current || !await allowed(config,store,current.user_id) || !(await store.passkeyIds(current.user_id)).length)
          return res.sendStatus(403);
        return start(req,res,provider,null,"",browserSessionHash(req));
      }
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
