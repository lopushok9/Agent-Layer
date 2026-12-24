import { claimSeat } from "./access.js";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { sha256 } from "./security.js";
import { Usage } from "./usage.js";

export type OAuthClient = { clientId: string; clientName: string; redirectUris: string[] };
export type LoginState = { id: string; clientId: string; redirectUri: string; state: string; codeChallenge: string; resource: string; scope: string };
export type AuthorizationCode = LoginState & { userId: string };
export type PasskeyPurpose = "login" | "register" | "add";
export type StoredPasskey = { id: string; userId: string; publicKey: Uint8Array; counter: number; transports: string[] };
export type NewPasskey = { id: string; publicKey: Uint8Array; counter: number; transports: string[]; deviceType: "singleDevice" | "multiDevice"; backedUp: boolean };
export type Preview = { id: string; userId: string; method: string; url: string; headers: Record<string,string> | null; body: unknown; textBody: string | null; paymentRequired: string | null; payerAddress: string | null; fingerprint: string; scheme: string; amount: string; payTo: string; expiresAt: Date };
export type ArcReservation = { transferId: string; to: string; amount: bigint };
export type PersonalToken = { id: string; label: string; hint: string; createdAt: Date; expiresAt: Date; lastUsedAt: Date | null };
// Fail a request instead of hanging when the database has no free connection.
export const POOL_CONNECT_TIMEOUT_MS = 10_000;
export type BatchChannelContext = { chargedCumulativeAmount?:string; balance?:string; totalClaimed?:string; signedMaxClaimable?:string; signature?:`0x${string}` };

export class Store {
  readonly pool: Pool;
  readonly usage: Usage;
  // A payment holds its advisory-lock connection for the whole paid request and
  // still needs the main pool for its own queries. Sharing one pool lets enough
  // concurrent payments take every connection and then wait on each other forever.
  readonly lockPool: Pool;
  private oauthCleanupTimer?:ReturnType<typeof setInterval>;
  constructor(databaseUrl: string, private readonly publicEnrollment = false) { const options={ connectionString: databaseUrl, ssl: databaseTls(databaseUrl), connectionTimeoutMillis: POOL_CONNECT_TIMEOUT_MS }; this.pool = new Pool(options); this.lockPool = new Pool(options); this.usage = new Usage(this.pool); }
  async close() { if(this.oauthCleanupTimer)clearInterval(this.oauthCleanupTimer);await Promise.all([this.pool.end(),this.lockPool.end()]); }
  async migrate() { const c = await this.pool.connect(); try { await runMigrations(c); } finally { c.release(); } }

  async registerClient(clientName: string, redirectUris: string[]): Promise<OAuthClient> {
    const clientId = `mcp_${randomUUID()}`;
    const row = await this.pool.query(`INSERT INTO oauth_clients (client_id,client_name,redirect_uris) VALUES ($1,$2,$3) RETURNING client_id,client_name,redirect_uris`, [clientId, clientName, JSON.stringify(redirectUris)]);
    return mapClient(row.rows[0]);
  }
  async getClient(clientId: string): Promise<OAuthClient | null> {
    const row = await this.pool.query(`UPDATE oauth_clients SET last_used_at=now() WHERE client_id=$1 RETURNING client_id,client_name,redirect_uris`, [clientId]);
    return row.rowCount ? mapClient(row.rows[0]) : null;
  }
  async consumeRateLimit(bucket:string,subjectHash:string,limit:number,windowSeconds:number):Promise<boolean>{
    const r=await this.pool.query(`INSERT INTO oauth_rate_limits(bucket,subject_hash,window_start,request_count) VALUES($1,$2,now(),1) ON CONFLICT(bucket,subject_hash) DO UPDATE SET request_count=CASE WHEN oauth_rate_limits.window_start<=now()-make_interval(secs=>$4) THEN 1 ELSE oauth_rate_limits.request_count+1 END,window_start=CASE WHEN oauth_rate_limits.window_start<=now()-make_interval(secs=>$4) THEN now() ELSE oauth_rate_limits.window_start END RETURNING request_count<=$3 AS allowed`,[bucket,subjectHash,limit,windowSeconds]);
    return r.rows[0]?.allowed===true;
  }
  async startOAuthCleanup(){
    await this.cleanupOAuthArtifacts();this.oauthCleanupTimer=setInterval(()=>{void this.cleanupOAuthArtifacts().catch(error=>console.error("OAuth cleanup failed",error));},15*60*1000);this.oauthCleanupTimer.unref();
  }
  async cleanupOAuthArtifacts(){
    await this.pool.query(`UPDATE payment_previews SET request_headers=NULL WHERE request_headers IS NOT NULL AND expires_at<=now(); DELETE FROM account_key_flows WHERE expires_at<=now(); DELETE FROM browser_sessions WHERE expires_at<=now(); DELETE FROM browser_logins WHERE expires_at<=now(); DELETE FROM oauth_login_states WHERE expires_at<=now(); DELETE FROM passkey_challenges WHERE expires_at<=now(); DELETE FROM usage_events WHERE at<=now()-interval '400 days'; DELETE FROM oauth_pending_consents WHERE expires_at<=now(); DELETE FROM oauth_codes WHERE expires_at<=now(); DELETE FROM refresh_tokens WHERE expires_at<=now() OR (revoked_at IS NOT NULL AND revoked_at<=now()-interval '1 day'); DELETE FROM oauth_rate_limits WHERE window_start<=now()-interval '1 day'; DELETE FROM token_login_states WHERE expires_at<=now(); DELETE FROM token_manager_sessions WHERE expires_at<=now(); DELETE FROM link_connect_attempts WHERE expires_at<=now(); DELETE FROM personal_access_tokens WHERE expires_at<=now()-interval '30 days' OR revoked_at<=now()-interval '30 days'; DELETE FROM oauth_clients c WHERE COALESCE(c.last_used_at,c.created_at)<=now()-interval '90 days' AND NOT EXISTS(SELECT 1 FROM oauth_login_states s WHERE s.client_id=c.client_id) AND NOT EXISTS(SELECT 1 FROM oauth_pending_consents p WHERE p.client_id=c.client_id) AND NOT EXISTS(SELECT 1 FROM oauth_codes o WHERE o.client_id=c.client_id) AND NOT EXISTS(SELECT 1 FROM refresh_tokens r WHERE r.client_id=c.client_id);`);
  }
  async createLoginState(data: Omit<LoginState, "id">): Promise<string> {
    const id = randomUUID();
    await this.pool.query(`INSERT INTO oauth_login_states (id,client_id,redirect_uri,oauth_state,code_challenge,resource,scope,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '10 minutes')`, [id,data.clientId,data.redirectUri,data.state,data.codeChallenge,data.resource,data.scope]);
    return id;
  }
  async hasLoginState(id:string):Promise<boolean>{
    const r=await this.pool.query(`SELECT 1 FROM oauth_login_states WHERE id=$1 AND expires_at>now()`,[id]);
    return Boolean(r.rowCount);
  }
  async consumeLoginState(id: string): Promise<LoginState | null> {
    const r = await this.pool.query(`DELETE FROM oauth_login_states WHERE id=$1 AND expires_at>now() RETURNING *`, [id]);
    if (!r.rowCount) return null;
    const x = r.rows[0]; return { id:x.id, clientId:x.client_id, redirectUri:x.redirect_uri, state:x.oauth_state, codeChallenge:x.code_challenge, resource:x.resource, scope:x.scope };
  }
  async upsertIdentity(provider: string, providerSubject: string, displayName: string | null, email: string | null): Promise<string> {
    const c = await this.pool.connect();
    try { await c.query("BEGIN");
      // FOR UPDATE cannot lock a missing identity during simultaneous first logins.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", [JSON.stringify([provider,providerSubject])]);
      const r = await c.query(`SELECT user_id FROM oauth_identities WHERE provider=$1 AND provider_subject=$2 FOR UPDATE`, [provider, providerSubject]);
      let userId: string;
      const created = !r.rowCount;
      if (r.rowCount) userId = r.rows[0].user_id;
      else { userId=randomUUID(); await c.query(`INSERT INTO users(id,display_name,email) VALUES ($1,$2,$3)`,[userId,displayName,email]); await c.query(`INSERT INTO oauth_identities(provider,provider_subject,user_id) VALUES ($1,$2,$3)`,[provider,providerSubject,userId]); }
      if (this.publicEnrollment) await c.query("INSERT INTO user_access(user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
      await c.query("COMMIT");
      this.usage.record({ kind: "auth", name: provider, userId, ok: true, detail: created ? "new_user" : null });
      return userId;
    } catch(e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  }
  async createPasskeyChallenge(c: { purpose: PasskeyPurpose; challenge: string; loginState?: string; consentToken?: string }): Promise<string> {
    const id = randomUUID();
    await this.pool.query(`INSERT INTO passkey_challenges(id,purpose,challenge,login_state,consent_token_hash,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '5 minutes')`, [id, c.purpose, c.challenge, c.loginState ?? null, c.consentToken ? sha256(c.consentToken) : null]);
    return id;
  }
  async consumePasskeyChallenge(id: string, purpose: PasskeyPurpose): Promise<{ challenge: string; loginState: string | null; consentTokenHash: string | null } | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const r = await this.pool.query(`DELETE FROM passkey_challenges WHERE id=$1 AND purpose=$2 AND expires_at>now() RETURNING challenge,login_state,consent_token_hash`, [id, purpose]);
    if (!r.rowCount) return null;
    const x = r.rows[0]; return { challenge: x.challenge, loginState: x.login_state, consentTokenHash: x.consent_token_hash };
  }
  async passkeyCredential(id: string): Promise<StoredPasskey | null> {
    const r = await this.pool.query(`SELECT credential_id,user_id,public_key,counter,transports FROM passkey_credentials WHERE credential_id=$1`, [id]);
    if (!r.rowCount) return null;
    const x = r.rows[0]; return { id: x.credential_id, userId: x.user_id, publicKey: new Uint8Array(x.public_key), counter: Number(x.counter), transports: x.transports };
  }
  async passkeyIds(userId: string): Promise<{ id: string; transports: string[] }[]> {
    const r = await this.pool.query(`SELECT credential_id,transports FROM passkey_credentials WHERE user_id=$1`, [userId]);
    return r.rows.map(x => ({ id: x.credential_id, transports: x.transports }));
  }
  // A new passkey creates its user, or joins an existing one (userId given);
  // either way it is also recorded as a 'passkey' identity of that user.
  async savePasskey(p: NewPasskey, userId?: string, inviteHash?: string): Promise<string> {
    const c = await this.pool.connect();
    try { await c.query("BEGIN");
      const owner = userId ?? randomUUID();
      if (!userId) {
        await c.query(`INSERT INTO users(id,display_name,email) VALUES ($1,NULL,NULL)`, [owner]);
        if (inviteHash) {
          if (!await claimSeat(c,owner,inviteHash)) throw new InvitationUnavailable();
        } else if (this.publicEnrollment) await c.query("INSERT INTO user_access(user_id) VALUES ($1)", [owner]);
      }
      await c.query(`INSERT INTO oauth_identities(provider,provider_subject,user_id) VALUES ('passkey',$1,$2)`, [p.id, owner]);
      await c.query(`INSERT INTO passkey_credentials(credential_id,user_id,public_key,counter,transports,device_type,backed_up) VALUES($1,$2,$3,$4,$5,$6,$7)`, [p.id, owner, Buffer.from(p.publicKey), p.counter, p.transports, p.deviceType, p.backedUp]);
      await c.query("COMMIT");
      this.usage.record({ kind: "auth", name: userId ? "passkey_add" : "passkey_register", userId: owner, ok: true, detail: userId ? null : "new_user" });
      return owner;
    } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  }
  async markPasskeyUsed(id: string, counter: number, backedUp: boolean) {
    const r = await this.pool.query(`UPDATE passkey_credentials SET counter=$2, backed_up=$3, last_used_at=now() WHERE credential_id=$1 RETURNING user_id`, [id, counter, backedUp]);
    if (r.rowCount) this.usage.record({ kind: "auth", name: "passkey", userId: r.rows[0].user_id, ok: true });
  }
  // The user of a pending consent the browser holds the token of: proof the
  // user has just signed in, so a passkey may be added to that account.
  async pendingConsentUser(token: string): Promise<{ userId: string; name: string | null } | null> {
    const r = await this.pool.query(`SELECT p.user_id,u.email,u.display_name FROM oauth_pending_consents p JOIN users u ON u.id=p.user_id WHERE p.token_hash=$1 AND p.approved_at IS NULL AND p.expires_at>now()`, [sha256(token)]);
    if (!r.rowCount) return null;
    const x = r.rows[0]; return { userId: x.user_id, name: x.email ?? x.display_name ?? null };
  }
  async createAuthorizationCode(state: LoginState, userId: string, ttlSeconds: number): Promise<string> {
    const code=randomTokenCompat(); await this.pool.query(`INSERT INTO oauth_codes(code_hash,user_id,client_id,redirect_uri,code_challenge,resource,scope,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now()+($8*interval '1 second'))`,[sha256(code),userId,state.clientId,state.redirectUri,state.codeChallenge,state.resource,state.scope,ttlSeconds]); return code;
  }
  async createPendingConsent(state:LoginState,userId:string,ttlSeconds:number,binding:string|null=null):Promise<string>{
    const token=randomTokenCompat();
    await this.pool.query(`INSERT INTO oauth_pending_consents(token_hash,user_id,client_id,redirect_uri,oauth_state,code_challenge,resource,scope,expires_at,browser_session_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+($9*interval '1 second'),$10)`,[sha256(token),userId,state.clientId,state.redirectUri,state.state,state.codeChallenge,state.resource,state.scope,ttlSeconds,binding]);
    return token;
  }
  async approvePendingConsent(token:string,binding:string|null=null):Promise<AuthorizationCode|null>{
    const tokenHash=sha256(token);const c=await this.pool.connect();
    try{await c.query("BEGIN");const r=await c.query(`SELECT * FROM oauth_pending_consents WHERE token_hash=$1 AND expires_at>now()
      AND (browser_session_hash IS NULL OR (browser_session_hash=$2 AND EXISTS (
        SELECT 1 FROM browser_sessions b WHERE b.token_hash=$2 AND b.expires_at>now()
        AND b.user_id=oauth_pending_consents.user_id))) FOR UPDATE`,[tokenHash,binding]);
      if(!r.rowCount){await c.query("ROLLBACK");return null;}const x=r.rows[0];
      if(!x.approved_at){await c.query(`INSERT INTO oauth_codes(code_hash,user_id,client_id,redirect_uri,code_challenge,resource,scope,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[tokenHash,x.user_id,x.client_id,x.redirect_uri,x.code_challenge,x.resource,x.scope,x.expires_at]);await c.query(`UPDATE oauth_pending_consents SET approved_at=now() WHERE token_hash=$1`,[tokenHash]);}
      await c.query("COMMIT");return{id:"",userId:x.user_id,clientId:x.client_id,redirectUri:x.redirect_uri,state:x.oauth_state,codeChallenge:x.code_challenge,resource:x.resource,scope:x.scope};
    }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
  }
  async denyPendingConsent(token:string,binding:string|null=null):Promise<AuthorizationCode|null>{
    const r=await this.pool.query(`DELETE FROM oauth_pending_consents WHERE token_hash=$1 AND approved_at IS NULL AND expires_at>now() AND (browser_session_hash IS NULL OR browser_session_hash=$2) RETURNING *`,[sha256(token),binding]);if(!r.rowCount)return null;const x=r.rows[0];return{id:"",userId:x.user_id,clientId:x.client_id,redirectUri:x.redirect_uri,state:x.oauth_state,codeChallenge:x.code_challenge,resource:x.resource,scope:x.scope};
  }
  async consumeAuthorizationCode(code: string): Promise<AuthorizationCode | null> {
    const r=await this.pool.query(`DELETE FROM oauth_codes WHERE code_hash=$1 AND expires_at>now() RETURNING *`,[sha256(code)]); if(!r.rowCount)return null; const x=r.rows[0]; return {id:"",userId:x.user_id,clientId:x.client_id,redirectUri:x.redirect_uri,state:"",codeChallenge:x.code_challenge,resource:x.resource,scope:x.scope};
  }
  async createRefreshToken(userId:string,clientId:string,scope:string,ttlSeconds:number):Promise<string>{const t=randomTokenCompat();await this.pool.query(`INSERT INTO refresh_tokens(token_hash,user_id,client_id,scope,family_id,expires_at) VALUES($1,$2,$3,$4,$5,now()+($6*interval '1 second'))`,[sha256(t),userId,clientId,scope,randomUUID(),ttlSeconds]);return t;}
  async rotateRefreshToken(token:string,clientId:string,ttlSeconds:number){const c=await this.pool.connect();try{await c.query("BEGIN");const r=await c.query(`SELECT user_id,scope,family_id,expires_at,revoked_at,used_at FROM refresh_tokens WHERE token_hash=$1 AND client_id=$2 FOR UPDATE`,[sha256(token),clientId]);if(!r.rowCount){await c.query("ROLLBACK");return null;}const current=r.rows[0];if(current.used_at){await c.query(`UPDATE refresh_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE family_id=$1`,[current.family_id]);await c.query("COMMIT");return null;}if(current.revoked_at||new Date(current.expires_at).getTime()<=Date.now()){await c.query("ROLLBACK");return null;}await c.query(`UPDATE refresh_tokens SET used_at=now() WHERE token_hash=$1`,[sha256(token)]);const next=randomTokenCompat();await c.query(`INSERT INTO refresh_tokens(token_hash,user_id,client_id,scope,family_id,expires_at) VALUES($1,$2,$3,$4,$5,now()+($6*interval '1 second'))`,[sha256(next),current.user_id,clientId,current.scope,current.family_id,ttlSeconds]);await c.query("COMMIT");return{token:next,userId:current.user_id as string,scope:current.scope as string};}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}}
  async revokeRefreshToken(token:string){await this.pool.query(`UPDATE refresh_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE family_id=(SELECT family_id FROM refresh_tokens WHERE token_hash=$1)`,[sha256(token)]);}
  async createTokenLoginState():Promise<string>{const id=randomUUID();await this.pool.query(`INSERT INTO token_login_states(id,expires_at) VALUES($1,now()+interval '10 minutes')`,[id]);return id;}
  async hasTokenLoginState(id:string):Promise<boolean>{const r=await this.pool.query(`SELECT 1 FROM token_login_states WHERE id=$1 AND expires_at>now()`,[id]);return Boolean(r.rowCount);}
  async consumeTokenLoginState(id:string):Promise<boolean>{const r=await this.pool.query(`DELETE FROM token_login_states WHERE id=$1 AND expires_at>now()`,[id]);return Boolean(r.rowCount);}
  async createTokenManagerSession(userId:string,ttlSeconds:number):Promise<string>{const t=randomTokenCompat();await this.pool.query(`INSERT INTO token_manager_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+($3*interval '1 second'))`,[sha256(t),userId,ttlSeconds]);return t;}
  async getTokenManagerSession(token:string):Promise<string|null>{const r=await this.pool.query(`SELECT user_id FROM token_manager_sessions WHERE token_hash=$1 AND expires_at>now()`,[sha256(token)]);return r.rowCount?r.rows[0].user_id as string:null;}
  async listPersonalTokens(userId:string):Promise<PersonalToken[]>{const r=await this.pool.query(`SELECT id,label,hint,created_at,expires_at,last_used_at FROM personal_access_tokens WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY created_at DESC`,[userId]);return r.rows.map(mapPersonalToken);}
  async createPersonalToken(userId:string,token:string,label:string,scope:string,ttlDays:number,maxActive:number):Promise<PersonalToken|null>{
    const c=await this.pool.connect();
    try{await c.query("BEGIN");await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`,[`pat:${userId}`]);
      const n=await c.query(`SELECT count(*)::int AS n FROM personal_access_tokens WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now()`,[userId]);
      if(n.rows[0].n>=maxActive){await c.query("ROLLBACK");return null;}
      const r=await c.query(`INSERT INTO personal_access_tokens(id,user_id,token_hash,label,hint,scope,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+($7*interval '1 day')) RETURNING id,label,hint,created_at,expires_at,last_used_at`,[randomUUID(),userId,sha256(token),label,token.slice(-4),scope,ttlDays]);
      await c.query("COMMIT");return mapPersonalToken(r.rows[0]);
    }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
  }
  async revokePersonalToken(userId:string,id:string):Promise<boolean>{const r=await this.pool.query(`UPDATE personal_access_tokens SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`,[id,userId]);return Boolean(r.rowCount);}
  // Touches last_used_at at most once a minute so a busy connector does not
  // turn every MCP call into a write.
  async verifyPersonalToken(token:string):Promise<{id:string;userId:string;scope:string;expiresAt:Date}|null>{const r=await this.pool.query(`UPDATE personal_access_tokens SET last_used_at=CASE WHEN last_used_at IS NULL OR last_used_at<now()-interval '1 minute' THEN now() ELSE last_used_at END WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() RETURNING id,user_id,scope,expires_at`,[sha256(token)]);if(!r.rowCount)return null;const x=r.rows[0];return{id:x.id,userId:x.user_id,scope:x.scope,expiresAt:new Date(x.expires_at)};}
  async arcTransferredToday(userId:string):Promise<bigint>{const r=await this.pool.query(`SELECT COALESCE(sum(amount),0)::text total FROM arc_transfers WHERE user_id=$1 AND created_at>now()-interval '24 hours' AND status IN ('reserved','submitted','confirmed','unknown')`,[userId]);return BigInt(r.rows[0].total);}
  async createArcPreview(p:{userId:string;to:string;amount:bigint;fee:bigint},ttlSeconds:number){const id=randomUUID();const r=await this.pool.query(`INSERT INTO arc_transfer_previews(id,user_id,to_address,amount,fee_estimate,expires_at) VALUES($1,$2,$3,$4,$5,now()+($6*interval '1 second')) RETURNING expires_at`,[id,p.userId,p.to,p.amount.toString(),p.fee.toString(),ttlSeconds]);return{id,expiresAt:r.rows[0].expires_at as Date};}
  // Consumes the preview and records the transfer in one transaction, under a
  // per-user lock, so the daily cap cannot be raced and a preview pays once.
  async reserveArcTransfer(userId:string,previewId:string,purpose:string,dailyLimit:bigint):Promise<ArcReservation|null>{
    const c=await this.pool.connect();
    try{await c.query("BEGIN");await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`,[`arc:${userId}`]);
      const p=await c.query(`UPDATE arc_transfer_previews SET used_at=now() WHERE id=$1 AND user_id=$2 AND used_at IS NULL AND expires_at>now() RETURNING to_address,amount`,[previewId,userId]);
      if(!p.rowCount){await c.query("ROLLBACK");return null;}
      const amount=BigInt(p.rows[0].amount);
      const spent=await c.query(`SELECT COALESCE(sum(amount),0)::text total FROM arc_transfers WHERE user_id=$1 AND created_at>now()-interval '24 hours' AND status IN ('reserved','submitted','confirmed','unknown')`,[userId]);
      if(BigInt(spent.rows[0].total)+amount>dailyLimit){await c.query("ROLLBACK");throw new Error("daily Arc transfer limit exceeded");}
      const id=randomUUID();await c.query(`INSERT INTO arc_transfers(id,user_id,preview_id,to_address,amount,purpose,status) VALUES($1,$2,$3,$4,$5,$6,'reserved')`,[id,userId,previewId,p.rows[0].to_address,amount.toString(),purpose]);
      await c.query("COMMIT");return{transferId:id,to:p.rows[0].to_address as string,amount};
    }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
  }
  async finishArcTransfer(id:string,status:"submitted"|"confirmed"|"failed"|"unknown",txHash:string|null,error:string|null){await this.pool.query(`UPDATE arc_transfers SET status=$2,tx_hash=COALESCE($3,tx_hash),error=$4,completed_at=CASE WHEN $2 IN ('confirmed','failed') THEN now() ELSE completed_at END WHERE id=$1`,[id,status,txHash,error]);}
  async getWallet(userId:string){const r=await this.pool.query(`SELECT cdp_account_name,address FROM wallets WHERE user_id=$1`,[userId]);return r.rowCount?{accountName:r.rows[0].cdp_account_name as string,address:r.rows[0].address as string|null}:null;}
  async saveWallet(userId:string,accountName:string,address:string){await this.pool.query(`INSERT INTO wallets(user_id,cdp_account_name,address) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET address=excluded.address`,[userId,accountName,address]);}
  async getBatchChannel(userId:string,channelId:string):Promise<BatchChannelContext|undefined>{const r=await this.pool.query(`SELECT context FROM batch_payment_channels WHERE user_id=$1 AND channel_id=$2`,[userId,channelId.toLowerCase()]);return r.rowCount?r.rows[0].context as BatchChannelContext:undefined;}
  async setBatchChannel(userId:string,channelId:string,context:BatchChannelContext){await this.pool.query(`INSERT INTO batch_payment_channels(user_id,channel_id,context) VALUES($1,$2,$3) ON CONFLICT(user_id,channel_id) DO UPDATE SET context=excluded.context,updated_at=now()`,[userId,channelId.toLowerCase(),JSON.stringify(context)]);}
  async deleteBatchChannel(userId:string,channelId:string){await this.pool.query(`DELETE FROM batch_payment_channels WHERE user_id=$1 AND channel_id=$2`,[userId,channelId.toLowerCase()]);}
  async withPaymentLock<T>(userId:string,action:()=>Promise<T>):Promise<T>{const c=await this.lockPool.connect();const key=`x402-payment:${userId}`;try{await c.query(`SELECT pg_advisory_lock(hashtextextended($1,0))`,[key]);return await action();}finally{try{await c.query(`SELECT pg_advisory_unlock(hashtextextended($1,0))`,[key]);}finally{c.release();}}}
  async createPreview(p:Omit<Preview,"id"|"expiresAt">,ttlSeconds:number){const id=randomUUID();const r=await this.pool.query(`INSERT INTO payment_previews(id,user_id,method,url,request_body,fingerprint,scheme,amount,pay_to,expires_at,request_headers,request_text_body,payment_required,payer_address) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+($10*interval '1 second'),$11,$12,$13,$14) RETURNING expires_at`,[id,p.userId,p.method,p.url,JSON.stringify(p.body),p.fingerprint,p.scheme,p.amount,p.payTo,ttlSeconds,p.headers?JSON.stringify(p.headers):null,p.textBody,p.paymentRequired,p.payerAddress]);return{id,expiresAt:r.rows[0].expires_at as Date};}
  async reservePayment(userId:string,previewId:string,dailyLimit:bigint|null,purpose:string){const c=await this.pool.connect();try{await c.query("BEGIN");await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`,[userId]);const p=await c.query(`UPDATE payment_previews SET used_at=now() WHERE id=$1 AND user_id=$2 AND used_at IS NULL AND expires_at>now() RETURNING *`,[previewId,userId]);if(!p.rowCount){const why=await c.query(`SELECT used_at IS NOT NULL AS used,expires_at<=now() AS expired FROM payment_previews WHERE id=$1 AND user_id=$2`,[previewId,userId]);await c.query("ROLLBACK");throw new Error(previewUnavailableMessage(why.rows[0]));}const amount=BigInt(p.rows[0].amount);if(dailyLimit!==null){const spent=await c.query(`SELECT COALESCE(sum(amount::numeric),0)::text total FROM payments WHERE user_id=$1 AND created_at>now()-interval '24 hours' AND status IN ('reserved','settled','unknown')`,[userId]);if(BigInt(spent.rows[0].total)+amount>dailyLimit){await c.query("ROLLBACK");throw new Error("daily spend limit exceeded");}}const paymentId=randomUUID();await c.query(`INSERT INTO payments(id,user_id,preview_id,scheme,amount,purpose,status) VALUES($1,$2,$3,$4,$5,$6,'reserved')`,[paymentId,userId,previewId,p.rows[0].scheme,amount.toString(),purpose]);await c.query("COMMIT");const x=p.rows[0];return{paymentId,preview:{id:x.id,userId:x.user_id,method:x.method,url:x.url,headers:x.request_headers??null,body:x.request_body,textBody:x.request_text_body??null,paymentRequired:x.payment_required??null,payerAddress:x.payer_address??null,fingerprint:x.fingerprint,scheme:x.scheme,amount:x.amount,payTo:x.pay_to,expiresAt:x.expires_at} as Preview};}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}}
  async scrubPreview(id:string){await this.pool.query(`UPDATE payment_previews SET request_headers=NULL WHERE id=$1 AND request_headers IS NOT NULL`,[id]);}
  async finishPayment(id:string,status:"settled"|"failed"|"unknown",transaction:string|null,responseStatus:number|null,error:string|null,settledAmount:string|null=null){await this.pool.query(`UPDATE payments SET status=$2,transaction_hash=$3,response_status=$4,error=$5,settled_amount=$6,completed_at=now() WHERE id=$1`,[id,status,transaction,responseStatus,error,settledAmount]);}

  // Link Agent Wallet. An attempt is created by the MCP tool, started once by
  // the same user after re-confirming their identity, and consumed once by
  // Link's callback, which matches it by the hash of the OAuth state.
  async createLinkAttempt(userId:string,ttlSeconds:number):Promise<{id:string;expiresAt:Date}>{const id=randomUUID();const r=await this.pool.query(`INSERT INTO link_connect_attempts(id,user_id,expires_at) VALUES($1,$2,now()+($3*interval '1 second')) RETURNING expires_at`,[id,userId,ttlSeconds]);return{id,expiresAt:r.rows[0].expires_at as Date};}
  async getLinkAttempt(id:string):Promise<{userId:string}|null>{const r=await this.pool.query(`SELECT user_id FROM link_connect_attempts WHERE id=$1 AND started_at IS NULL AND expires_at>now()`,[id]);return r.rowCount?{userId:r.rows[0].user_id as string}:null;}
  async startLinkAttempt(id:string,userId:string,stateHash:string,bindingHash:string,verifierEnc:string):Promise<boolean>{const r=await this.pool.query(`UPDATE link_connect_attempts SET started_at=now(),oauth_state_hash=$3,browser_binding_hash=$4,code_verifier_enc=$5 WHERE id=$1 AND user_id=$2 AND started_at IS NULL AND expires_at>now()`,[id,userId,stateHash,bindingHash,verifierEnc]);return Boolean(r.rowCount);}
  async consumeLinkAttempt(stateHash:string):Promise<LinkAttempt|null>{const r=await this.pool.query(`DELETE FROM link_connect_attempts WHERE oauth_state_hash=$1 AND started_at IS NOT NULL AND expires_at>now() RETURNING id,user_id,browser_binding_hash,code_verifier_enc`,[stateHash]);if(!r.rowCount)return null;const x=r.rows[0];return{id:x.id,userId:x.user_id,bindingHash:x.browser_binding_hash,verifierEnc:x.code_verifier_enc};}
  async getLinkConnection(userId:string):Promise<LinkConnection|null>{const r=await this.pool.query(`SELECT * FROM link_connections WHERE user_id=$1`,[userId]);return r.rowCount?mapLinkConnection(r.rows[0]):null;}
  // Refresh tokens rotate, so every read-refresh-write and every revocation of
  // one user's grant runs under a row lock: two concurrent refreshes would
  // otherwise spend the same refresh token and lose the connection.
  async withLinkConnection<T>(userId:string,action:(current:LinkConnection|null,tx:LinkConnectionTx)=>Promise<T>):Promise<T>{
    const c=await this.pool.connect();
    try{await c.query("BEGIN");await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`,[`link:${userId}`]);
      const r=await c.query(`SELECT * FROM link_connections WHERE user_id=$1 FOR UPDATE`,[userId]);
      const tx:LinkConnectionTx={
        save:async(x)=>{await c.query(`INSERT INTO link_connections(user_id,link_user_id,email,scope,access_token_enc,access_expires_at,refresh_token_enc) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id) DO UPDATE SET link_user_id=excluded.link_user_id,email=excluded.email,scope=excluded.scope,access_token_enc=excluded.access_token_enc,access_expires_at=excluded.access_expires_at,refresh_token_enc=excluded.refresh_token_enc,updated_at=now()`,[userId,x.linkUserId,x.email,x.scope,x.accessTokenEnc,x.accessExpiresAt,x.refreshTokenEnc]);},
        remove:async()=>{await c.query(`DELETE FROM link_connections WHERE user_id=$1`,[userId]);},
      };
      const result=await action(r.rowCount?mapLinkConnection(r.rows[0]):null,tx);
      await c.query("COMMIT");return result;
    }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
  }
  async recordLinkSpendRequest(x:LinkSpendRequestRecord){await this.pool.query(`INSERT INTO link_spend_requests(id,user_id,credential_type,amount,currency,merchant_name,merchant_url,merchant_account_id,context,test) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING`,[x.id,x.userId,x.credentialType,x.amount,x.currency,x.merchantName,x.merchantUrl,x.merchantAccountId,x.context,x.test]);}
}

export type LinkAttempt = { id: string; userId: string; bindingHash: string; verifierEnc: string };
export type LinkConnection = { userId: string; linkUserId: string | null; email: string | null; scope: string; accessTokenEnc: string; accessExpiresAt: Date; refreshTokenEnc: string; createdAt: Date };
export type LinkConnectionInput = Omit<LinkConnection, "userId" | "createdAt">;
export type LinkConnectionTx = { save(connection: LinkConnectionInput): Promise<void>; remove(): Promise<void> };
export type LinkSpendRequestRecord = { id: string; userId: string; credentialType: string; amount: number; currency: string; merchantName: string | null; merchantUrl: string | null; merchantAccountId: string | null; context: string; test: boolean };
function mapLinkConnection(x:any):LinkConnection{return{userId:x.user_id,linkUserId:x.link_user_id??null,email:x.email??null,scope:x.scope,accessTokenEnc:x.access_token_enc,accessExpiresAt:new Date(x.access_expires_at),refreshTokenEnc:x.refresh_token_enc,createdAt:new Date(x.created_at)};}

// Tells the agent which recovery applies: a used preview must never be retried as-is, an expired one only needs a fresh preview.
export function previewUnavailableMessage(row:{used?:boolean;expired?:boolean}|undefined){
  if(!row)return"preview not found for this user; call x402_preview again";
  if(row.used)return"preview was already used; a preview pays exactly once. Do not assume the earlier payment failed: check its result before calling x402_preview again";
  if(row.expired)return"preview expired before payment; call x402_preview again and pay before its expires_at";
  return"preview is not available; call x402_preview again";
}

// Applied in order on every start; each file must stay idempotent.
export const MIGRATIONS = ["001_initial.sql", "002_personal_tokens.sql", "003_arc_transfers.sql", "004_request_headers.sql", "005_preview_challenge.sql", "006_link_wallet.sql", "007_smart_wallets.sql", "008_managed_swaps.sql", "009_user_operation_proof.sql", "010_nonce_cancellation.sql", "011_wallet_replacements.sql", "012_wallet_signatures.sql", "013_dapp_connections.sql", "014_passkeys.sql", "015_usage_events.sql", "016_invites.sql", "017_consent_session.sql", "018_invite_passkeys.sql"] as const;
const migrationFile=(name:string)=>readFile(new URL(`../migrations/${name}`,import.meta.url),"utf8");
// Concurrent starts (several replicas, migrate:prod beside the app, parallel
// test files) race IF NOT EXISTS DDL on catalog indexes such as
// pg_type_typname_nsp_index, so migrations run under one advisory lock, as in
// Rails' Migrator and node-pg-migrate. Like their schema_migrations/pgmigrations
// ledgers, applied files are recorded and skipped: replaying ALTER TABLE on every
// start takes ACCESS EXCLUSIVE on live tables even when the column exists, which
// stalls traffic behind it and deadlocks transactions that already touched them.
// The files stay idempotent, so a database migrated before the ledger replays once.
export async function runMigrations(c: PoolClient) {
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('x402-payment-mcp:migrations',0))");
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    const applied = new Set((await c.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map(r => r.name));
    for (const name of MIGRATIONS.filter(n => !applied.has(n))) {
      await c.query(await migrationFile(name));
      await c.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    }
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
}

function mapClient(x:any):OAuthClient{return{clientId:x.client_id,clientName:x.client_name,redirectUris:x.redirect_uris};}
function mapPersonalToken(x:any):PersonalToken{return{id:x.id,label:x.label,hint:x.hint,createdAt:new Date(x.created_at),expiresAt:new Date(x.expires_at),lastUsedAt:x.last_used_at?new Date(x.last_used_at):null};}
function randomTokenCompat(){return randomUUID()+randomUUID().replaceAll("-","");}
export function databaseTls(databaseUrl:string){const url=new URL(databaseUrl);if(url.searchParams.get("sslmode")==="disable"||url.hostname==="localhost"||url.hostname==="127.0.0.1"||url.hostname.endsWith(".railway.internal"))return undefined;return{rejectUnauthorized:false};}

export class InvitationUnavailable extends Error {}
