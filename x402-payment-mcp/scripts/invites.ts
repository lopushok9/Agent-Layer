import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { Store } from "../src/store.js";
import { randomToken, sha256 } from "../src/security.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  count: { type: "string", default: "1" }, days: { type: "string", default: "30" },
  uses: { type: "string", default: "1" }, note: { type: "string", default: "" }
}});
function positive(value: string, max: number) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw Error("Invalid invitation limits");
  return n;
}
if (!process.env.DATABASE_URL) throw Error("Set DATABASE_URL");
const db = new Store(process.env.DATABASE_URL);
try {
  switch (positionals[0]) {
    case "create": {
      const url = new URL("/invite", process.env.PUBLIC_BASE_URL!);
      if (url.protocol !== "https:" && url.hostname !== "localhost") throw Error("HTTPS required");
      const count = positive(values.count, 1000);
      for (let i=0; i<count; i++) {
        const id = randomUUID(), code = randomToken(24);
        await db.pool.query(`INSERT INTO invites(id,code_hash,note,max_uses,expires_at)
          VALUES ($1,$2,$3,$4,now()+make_interval(days=>$5))`,
          [id, sha256(code), values.note, positive(values.uses,100000), positive(values.days,365)]);
        console.log(id, url.href + "#" + code);
      }
      break;
    }
    case "list":
      console.table((await db.pool.query("SELECT id,note,uses,max_uses,expires_at,revoked_at FROM invites ORDER BY created_at DESC")).rows);
      break;
    case "revoke":
      if (!(await db.pool.query("UPDATE invites SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL", [positionals[1]])).rowCount)
        throw Error("Missing or previously revoked invite");
      break;
    default: throw Error("Expected create, list or revoke UUID");
  }
} finally {
  await db.close();
}
