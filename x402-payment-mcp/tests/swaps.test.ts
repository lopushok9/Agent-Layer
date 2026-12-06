import assert from "node:assert/strict";
import test from "node:test";
import { Swaps } from "../src/swaps.js";

const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const input = { network: "base" as const, from_token: ETH, to_token: USDC, from_amount_atomic: "10000000000000000", slippage_bps: 50 };
function harness(opts: { uniswapFailures?: number; noUniswap?: boolean; op?: any } = {}) {
  const calls: string[] = [], seen: any[] = [];
  let failures = opts.uniswapFailures ?? 0;
  const cdp = { preview: async (...a: any[]) => { calls.push("cdp.preview"); seen.push(a); return { operation_id: "cdp-op" } as any; }, execute: async () => { calls.push("cdp.execute"); return { status: "submitted" } as any; }, operation: async () => opts.op ?? null };
  const uniswap = { preview: async (...a: any[]) => { calls.push("uniswap.preview"); seen.push(a); if (failures-- > 0) throw new Error("Uniswap found no route for these tokens and amount"); return { operation_id: "uni-op", route: { provider: "uniswap" } } as any; } };
  const transactions = { execute: async () => { calls.push("tx.execute"); return { status: "submitted" } as any; } };
  return { swaps: new Swaps(cdp, opts.noUniswap ? undefined : uniswap, transactions, async () => {}), calls, seen };
}

test("a swap is previewed through Uniswap with the caller's exact input", async () => {
  const h = harness();
  const r: any = await h.swaps.preview("u", input);
  assert.deepEqual(h.calls, ["uniswap.preview"]);
  assert.deepEqual(h.seen[0], ["u", input]);
  assert.equal(r.provider, "uniswap"); assert.equal(r.operation_id, "uni-op"); assert.match(r.next_step, /swap_execute/);
});

test("one failed Uniswap attempt is retried before falling back", async () => {
  const h = harness({ uniswapFailures: 1 });
  const r: any = await h.swaps.preview("u", input);
  assert.deepEqual(h.calls, ["uniswap.preview", "uniswap.preview"]);
  assert.equal(r.provider, "uniswap");
});

test("CDP is used after two failed Uniswap attempts, or when Uniswap is not configured", async () => {
  const failed = harness({ uniswapFailures: 2 }), r: any = await failed.swaps.preview("u", input);
  assert.deepEqual(failed.calls, ["uniswap.preview", "uniswap.preview", "cdp.preview"]);
  assert.equal(r.provider, "cdp"); assert.match(r.uniswap_unavailable, /no route/, "the reason is reported");
  const none = harness({ noUniswap: true }), r2: any = await none.swaps.preview("u", input);
  assert.deepEqual(none.calls, ["cdp.preview"]); assert.equal(r2.uniswap_unavailable, undefined);
});

test("swap_execute runs a Uniswap preview as its prepared calls and a CDP swap as a managed swap, nothing else", async () => {
  const uni = harness({ op: { kind: "calls", simulation: { route: { provider: "uniswap" } } } });
  await uni.swaps.execute("u", "id", "swap"); assert.deepEqual(uni.calls, ["tx.execute"]);
  const enso = harness({ op: { kind: "calls", simulation: { route: { provider: "enso" } } } });
  await enso.swaps.execute("u", "id", "swap"); assert.deepEqual(enso.calls, ["tx.execute"], "an Enso swap route from route_preview still executes");
  const cdp = harness({ op: { kind: "swap", simulation: {} } });
  await cdp.swaps.execute("u", "id", "swap"); assert.deepEqual(cdp.calls, ["cdp.execute"]);
  const action = harness({ op: { kind: "calls", simulation: { route: { provider: "enso", protocol: "aave-v3" } } } });
  await assert.rejects(action.swaps.execute("u", "id", "swap"), /not a swap preview/); assert.deepEqual(action.calls, []);
  const other = harness({ op: { kind: "calls", simulation: { route: { provider: "someone" } } } });
  await assert.rejects(other.swaps.execute("u", "id", "swap"), /not a swap preview/); assert.deepEqual(other.calls, []);
  // A plain transaction preview goes to the managed-swap path, whose store
  // refuses an operation of another kind.
  const plain = harness({ op: { kind: "calls", simulation: {} } });
  await plain.swaps.execute("u", "id", "swap"); assert.deepEqual(plain.calls, ["cdp.execute"]);
});
