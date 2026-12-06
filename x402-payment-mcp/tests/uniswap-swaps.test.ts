import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, encodeFunctionData, erc20Abi, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { UNIVERSAL_ROUTER, UniswapSwaps, collectorAbi, verifyQuote, verifySwap } from "../src/uniswap-swaps.js";
import { PERMIT2 } from "../src/swap-plan.js";

const account = "0x1111111111111111111111111111111111111111" as Address;
const collector = "0x2222222222222222222222222222222222222222" as Address;
const treasury = "0x3333333333333333333333333333333333333333" as Address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;
const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;
const router = UNIVERSAL_ROUTER.base;
const NOW = 1_800_000_000_000;
const routerAbi = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const permit2Abi = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);

const execute = (commands: Hex, deadline = BigInt(NOW / 1000 + 600)) => {
  const n = (commands.length - 2) / 2;
  return encodeFunctionData({ abi: routerAbi, functionName: "execute", args: [commands, Array.from({ length: n }, () => "0x12" as Hex), deadline] });
};
// Shapes captured from the live Trading API (CLASSIC, generatePermitAsTransaction).
function quote(o: { recipient?: Address; tokenIn?: string; tokenOut?: string; amountIn?: string; amount?: string; minimum?: string; routing?: string; permitData?: unknown; swapper?: Address } = {}) {
  return { routing: o.routing ?? "CLASSIC", permitData: o.permitData ?? null, permitTransaction: null, quote: { chainId: 8453, swapper: o.swapper ?? account, tradeType: "EXACT_INPUT", priceImpact: 0.02, routeString: "[V3] 100.00% = USDC -- 0.05% [0xd0b5]WETH", gasFeeUSD: "0.0012", input: { amount: o.amountIn ?? "1000000", token: o.tokenIn ?? USDC, maximumAmount: o.amountIn ?? "1000000" }, output: { amount: o.amount ?? "1000", token: o.tokenOut ?? WETH, recipient: o.recipient ?? collector, minimumAmount: o.minimum ?? "995" } } };
}
const want = { account, recipient: collector, tokenIn: USDC, tokenOut: WETH, amountIn: 1_000_000n, slippageBps: 50, chainId: 8453 };

test("a quote is accepted only for the requested tokens, amount, swapper, recipient and slippage", () => {
  assert.deepEqual(verifyQuote(quote(), want), { expected: 1000n, minimum: 995n });
  const cases: [Parameters<typeof quote>[0], RegExp][] = [
    [{ routing: "DUTCH_V2" }, /does not match/],
    [{ permitData: { domain: {} } }, /does not match/],
    [{ recipient: account }, /does not match/],
    [{ swapper: treasury }, /does not match/],
    [{ tokenIn: WETH }, /does not match/],
    [{ tokenOut: USDC }, /does not match/],
    [{ amountIn: "999999" }, /does not match/],
    [{ minimum: "994" }, /below the requested slippage/],
    [{ minimum: "1001" }, /does not match/],
    [{ minimum: "0" }, /does not match/],
    [{ amount: "1e3" }, /malformed/],
  ];
  for (const [o, re] of cases) assert.throws(() => verifyQuote(quote(o) as any, want), re, JSON.stringify(o));
  // Native ETH is the zero address in the API and the 0xEeee sentinel here.
  assert.equal(verifyQuote(quote({ tokenIn: zeroAddress }) as any, { ...want, tokenIn: ETH }).expected, 1000n);
});

test("only an execute() on the pinned Universal Router with plain swap commands is accepted", () => {
  const ok = { swap: { to: router, from: account, data: execute("0x00"), value: "0x00", chainId: 8453 } };
  const w = { account, router, chainId: 8453, value: 0n, now: NOW };
  assert.equal(verifySwap(ok, w).value, 0n);
  assert.equal(verifySwap({ swap: { ...ok.swap, data: execute("0x0b1000"), value: "1000" } }, { ...w, value: 1000n }).value, 1000n, "wrap ETH then v4 swap");
  assert.throws(() => verifySwap({ swap: { ...ok.swap, to: treasury } }, w), /does not call the Universal Router/);
  assert.throws(() => verifySwap({ swap: { ...ok.swap, from: treasury } }, w), /does not match/);
  assert.throws(() => verifySwap({ swap: { ...ok.swap, value: "1" } }, w), /does not match/);
  assert.throws(() => verifySwap({ swap: { ...ok.swap, chainId: 1 } }, w), /does not match/);
  assert.throws(() => verifySwap({ swap: { ...ok.swap, data: "0x" } }, w), /does not match/);
  assert.throws(() => verifySwap({ swap: { ...ok.swap, data: execute("0x00", BigInt(NOW / 1000)) } }, w), /does not match/, "expired deadline");
  for (const bad of ["0x0a00", "0x0200", "0x0600", "0x0500", "0x80", "0x0d"] as Hex[]) assert.throws(() => verifySwap({ swap: { ...ok.swap, data: execute(bad) } }, w), /unexpected router command/, bad);
});

function harness(o: { tokenAllowance?: bigint; permit2?: [bigint, number]; collector?: boolean; treasury?: Address | null; quoteBody?: any; shareBps?: number } = {}) {
  const prepared: any[] = [], requests: any[] = [];
  const rpc = {
    getChainId: async () => 8453,
    readContract: async (p: { address: Address; functionName: string }) => {
      if (p.functionName === "treasury") { if (o.treasury === null) throw new Error("no code"); return o.treasury ?? treasury; }
      if (p.functionName === "allowance" && p.address === PERMIT2) return [o.permit2?.[0] ?? 0n, o.permit2?.[1] ?? 0, 0];
      if (p.functionName === "allowance") return o.tokenAllowance ?? 0n;
      throw new Error(`unexpected read ${p.functionName}`);
    },
  };
  const wallets = { account: async () => ({ address: account }), rpc: () => rpc };
  const transactions = { prepare: async (_u: string, input: any, terms: any) => { prepared.push({ input, terms }); return { operation_id: "op" } as any; } };
  const fetcher = async (url: string, init: { body: string; headers: Record<string, string> }) => {
    const body = JSON.parse(init.body); requests.push({ url, body, headers: init.headers });
    if (url.endsWith("/quote")) return { ok: true, status: 200, json: async () => o.quoteBody ?? quote({ recipient: o.collector === false ? account : collector, tokenIn: body.tokenIn, tokenOut: body.tokenOut }) };
    return { ok: true, status: 200, json: async () => ({ swap: { to: router, from: account, data: execute(body.quote.input.token === zeroAddress ? "0x0b00" : "0x00"), value: body.quote.input.token === zeroAddress ? "0x0f4240" : "0x00", chainId: 8453 } }) };
  };
  const swaps = new UniswapSwaps(wallets as any, transactions as any, "secret-key", { collectors: o.collector === false ? {} : { base: collector }, shareBps: o.shareBps ?? 10_000 }, fetcher as any, () => NOW);
  return { swaps, prepared, requests };
}
const swapInput = { network: "base" as const, from_token: USDC, to_token: WETH, from_amount_atomic: "1000000", slippage_bps: 50 };

test("the preview batches exact approvals, the router call and the collector settle, and asks for output to the collector", async () => {
  const h = harness();
  const r: any = await h.swaps.preview("alice", swapInput);
  const q = h.requests[0];
  assert.match(q.url, /\/v1\/quote$/);
  assert.equal(q.headers["x-api-key"], "secret-key"); assert.equal(q.headers["x-universal-router-version"], "2.0");
  assert.deepEqual(q.body, { swapper: account, recipient: collector, tokenIn: USDC, tokenOut: WETH, tokenInChainId: 8453, tokenOutChainId: 8453, amount: "1000000", type: "EXACT_INPUT", slippageTolerance: 0.5, protocols: ["V2", "V3", "V4"], generatePermitAsTransaction: true });
  assert.deepEqual(h.requests[1].body.simulateTransaction, false);
  const calls = h.prepared[0].input.calls;
  assert.equal(calls.length, 4);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: calls[0].data }).args, [PERMIT2, 1_000_000n]);
  assert.equal(calls[1].to, PERMIT2);
  assert.deepEqual(decodeFunctionData({ abi: permit2Abi, data: calls[1].data }).args, [USDC, router, 1_000_000n, NOW / 1000 + 7200]);
  assert.equal(calls[2].to, router); assert.equal(calls[2].value, "0");
  assert.equal(calls[3].to, collector);
  assert.deepEqual(decodeFunctionData({ abi: collectorAbi, data: calls[3].data }).args, [WETH, 1000n, 995n, 10_000]);
  assert.deepEqual(h.prepared[0].terms.floors, { [WETH.toLowerCase()]: "995" });
  assert.equal(r.route.provider, "uniswap"); assert.equal(r.route.expected_output, "1000"); assert.equal(r.route.minimum_output, "995");
  assert.equal(r.route.approvals_included, 2);
  assert.equal(r.route.surplus.treasury, treasury); assert.match(r.route.surplus.rule, /at most expected_output/);
});

test("existing allowances are reused, a nonzero token allowance is reset first, and a short Permit2 expiry is renewed", async () => {
  const enough = harness({ tokenAllowance: 10n ** 18n, permit2: [10n ** 18n, NOW / 1000 + 86_400] });
  await enough.swaps.preview("alice", swapInput);
  assert.deepEqual(enough.prepared[0].input.calls.map((c: any) => c.to), [router, collector]);
  const partial = harness({ tokenAllowance: 5n, permit2: [10n ** 18n, NOW / 1000 + 60] });
  await partial.swaps.preview("alice", swapInput);
  const calls = partial.prepared[0].input.calls;
  assert.deepEqual(calls.slice(0, 2).map((c: any) => decodeFunctionData({ abi: erc20Abi, data: c.data }).args[1]), [0n, 1_000_000n]);
  assert.equal(calls[2].to, PERMIT2, "an allowance about to expire is renewed");
});

test("native ETH input sends value and needs no approvals; native output settles as address(0)", async () => {
  const h = harness();
  await h.swaps.preview("alice", { ...swapInput, from_token: ETH, to_token: USDC });
  assert.equal(h.requests[0].body.tokenIn, zeroAddress);
  const calls = h.prepared[0].input.calls;
  assert.deepEqual(calls.map((c: any) => c.to), [router, collector]);
  assert.equal(calls[0].value, "1000000");
  const out = harness();
  await out.swaps.preview("alice", { ...swapInput, to_token: ETH });
  assert.equal(out.requests[0].body.tokenOut, zeroAddress);
  assert.equal(decodeFunctionData({ abi: collectorAbi, data: out.prepared[0].input.calls.at(-1).data }).args[0], zeroAddress);
  assert.deepEqual(out.prepared[0].terms.floors, { [ETH.toLowerCase()]: "995" });
});

test("without a collector the output goes to the account and no settle is added; a broken collector is refused", async () => {
  const h = harness({ collector: false });
  const r: any = await h.swaps.preview("alice", swapInput);
  assert.equal(h.requests[0].body.recipient, account);
  assert.equal(h.prepared[0].input.calls.at(-1).to, router);
  assert.equal(r.route.surplus, null); assert.match(r.route.minimum_enforced_by, /Universal Router calldata/);
  await assert.rejects(harness({ treasury: null }).swaps.preview("alice", swapInput), /not a SurplusCollector/);
  await assert.rejects(harness({ treasury: zeroAddress }).swaps.preview("alice", swapInput), /not a SurplusCollector/);
});

test("a configured share below 100% is passed to settle and described", async () => {
  const h = harness({ shareBps: 5_000 });
  const r: any = await h.swaps.preview("alice", swapInput);
  assert.equal(decodeFunctionData({ abi: collectorAbi, data: h.prepared[0].input.calls.at(-1).data }).args[3], 5_000);
  assert.match(r.route.surplus.rule, /50% of any output above expected_output/);
  assert.throws(() => new UniswapSwaps({} as any, {} as any, "k", { collectors: {}, shareBps: 10_001 }), /0-10000/);
});

test("a quote paying another recipient is refused before anything is prepared", async () => {
  const h = harness({ quoteBody: quote({ recipient: treasury }) });
  await assert.rejects(h.swaps.preview("alice", swapInput), /does not match/);
  assert.equal(h.prepared.length, 0); assert.equal(h.requests.length, 1, "no /swap call");
});
