import type { Pool, PoolClient } from "pg";
import type { Config } from "./config.js";

export function restricted(config: Config) {
  return config.ACCESS_MODE === "invite_only" || config.ACCESS_MODE === "closed";
}

export async function allowed(config: Config, db: { pool?: Pool }, user: string) {
  if (!restricted(config)) return true;
  if (!db.pool) return false;
  return !!(await db.pool.query("SELECT 1 FROM user_access WHERE user_id=$1", [user])).rowCount;
}

// Serialize attempts by one identity before competing for the last seat.
export async function redeem(pool: Pool, user: string, hash: string) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [user]);
    const existing = await c.query("SELECT 1 FROM user_access WHERE user_id=$1", [user]);
    if (existing.rowCount) {
      await c.query("COMMIT");
      return true;
    }
    const claimed = await claimSeat(c,user,hash);
    await c.query("COMMIT");
    return claimed;
  } catch (error) {
    await c.query("ROLLBACK");
    throw error;
  } finally {
    c.release();
  }
}

// Caller owns the transaction, including identity and credential creation.
export async function claimSeat(c: PoolClient, user: string, hash: string) {
    const invite = await c.query(`UPDATE invites SET uses=uses+1
      WHERE code_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()
      AND uses<max_uses RETURNING id`, [hash]);
    if (invite.rowCount) {
      await c.query("INSERT INTO user_access(user_id,invite_id) VALUES ($1,$2)", [user, invite.rows[0].id]);
    }
    return !!invite.rowCount;
}
