import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { Pool } from "pg";
import type { Config } from "../src/config.js";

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
  const { walletConnectClient } = await import("../src/walletconnect.js");
  assert.equal(await walletConnectClient({} as Config, {} as Pool), null);
  assert.deepEqual([...optional], []);
});
