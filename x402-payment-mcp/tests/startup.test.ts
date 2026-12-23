import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { Pool } from "pg";
import type { Config } from "../src/config.js";
import type { DappServices } from "../src/dapps.js";

test("startup without WalletConnect skips the relay SDK and dApp utilities", async t => {
  const optional = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (/^@(walletconnect|reown)\//.test(specifier)) optional.add(specifier);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  // Include the application imports so eager loading via the dApp handlers is caught.
  await import("../src/app.js");
  const { startDapps } = await import("../src/walletconnect.js");
  assert.equal(await startDapps({} as Config, {} as Pool, {} as DappServices), undefined);
  assert.deepEqual([...optional], []);
});

test("dApp imports must succeed before the relay starts", async t => {
  const { startDapps } = await import("../src/walletconnect.js");
  const config = {
    WALLETCONNECT_PROJECT_ID: "a".repeat(32),
    WALLET_OPERATION_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
  } as Config;
  const kit = "data:text/javascript," + encodeURIComponent(`
    export const events = [];
    export const WalletKit = { init: async () => {
      events.push("init");
      return { on(name) { events.push(name); } };
    }};
  `);
  const { events } = await import(kit);
  let broken = true;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@walletconnect/core") return { url: "data:text/javascript,export class Core {}", shortCircuit: true };
      if (specifier === "@reown/walletkit") return { url: kit, shortCircuit: true };
      if (specifier === "./dapps.js" && broken) {
        return { url: "data:text/javascript,throw Error('missing handlers')", shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const log = t.mock.method(console, "error", () => {});
  assert.equal(await startDapps(config, {} as Pool, {} as DappServices), undefined);
  assert.match(log.mock.calls[0]!.arguments[0], /missing handlers/);
  assert.deepEqual(events, []);

  broken = false;
  assert.ok(await startDapps(config, {} as Pool, {} as DappServices));
  assert.deepEqual(events, ["init", "session_proposal", "session_request", "session_delete"]);
});
