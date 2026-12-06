import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, isAddressEqual, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import type { SmartWalletService } from "./smart-wallet.js";
import { chainIds, type WalletNetwork } from "./transaction-builder.js";
import type { TransactionService } from "./transactions.js";
import { NATIVE_TOKEN, PERMIT2, normalizeSwap, type SwapInput } from "./swap-plan.js";

// Universal Router 2.0, the router the Trading API builds calldata for when
// asked with x-universal-router-version: 2.0. Any other target is refused.
export const UNIVERSAL_ROUTER: Record<WalletNetwork, Address> = {
  base: "0x6fF5693b99212Da76ad316178A184AB56D299b43",
  ethereum: "0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af",
};
const ROUTER_VERSION = "2.0";
const API_BASE = "https://trade-api.gateway.uniswap.org/v1";
const routerAbi = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const permit2Abi = parseAbi([
  "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);
export const collectorAbi = parseAbi([
  "function treasury() view returns (address)",
  "function settle(address token, uint256 expected, uint256 minimum, uint16 shareBps) returns (uint256 toAccount, uint256 toTreasury)",
]);
// Universal Router commands a plain exact-input swap uses: V3_SWAP_EXACT_IN,
// SWEEP, V2_SWAP_EXACT_IN, WRAP_ETH, UNWRAP_WETH, BALANCE_CHECK_ERC20, V4_SWAP.
// Anything else (Permit2 permits or transfers of other tokens, PAY_PORTION or
// TRANSFER to a third party, position-manager calls) is refused, and so is the
// allow-revert flag, which would let a failed step pass silently.
const ALLOWED_COMMANDS = new Set([0x00, 0x04, 0x08, 0x0b, 0x0c, 0x0e, 0x10]);
// Bounded Permit2 allowance for the router: the exact input, valid long enough
// to outlive the preview, consumed by the swap itself.
const PERMIT2_EXPIRY_SECONDS = 2 * 3600;

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
type Backend = Pick<SmartWalletService, "account" | "rpc">;
type Transactions = Pick<TransactionService, "prepare">;
export type SurplusConfig = { collectors: Partial<Record<WalletNetwork, Address>>; shareBps: number };

type QuoteResponse = {
  routing?: unknown;
  permitData?: unknown;
  quote?: {
    chainId?: unknown; swapper?: unknown; tradeType?: unknown; priceImpact?: unknown; routeString?: unknown; gasFeeUSD?: unknown;
    input?: { amount?: unknown; token?: unknown };
    output?: { amount?: unknown; token?: unknown; recipient?: unknown; minimumAmount?: unknown };
  };
};
type SwapResponse = { swap?: { to?: unknown; from?: unknown; data?: unknown; value?: unknown; chainId?: unknown } };

// The Trading API names native ETH with the zero address; this wallet uses the
// 0xEeee sentinel, as do Enso and viem's asset tracing.
const apiToken = (t: Address) => isAddressEqual(t, NATIVE_TOKEN) ? zeroAddress : t;
const isNative = (t: Address) => isAddressEqual(t, NATIVE_TOKEN);
const atomic = (v: unknown) => { if (typeof v !== "string" || !/^\d{1,78}$/.test(v)) throw new UniswapRejected("Uniswap returned a malformed amount; nothing was prepared"); return BigInt(v); };

export class UniswapRejected extends Error {}

// swap_preview through the Uniswap Trading API. The API's quote and calldata
// are untrusted: the server checks the quoted tokens, amount, recipient and
// slippage, accepts only an execute() on the pinned Universal Router with plain
// swap commands, builds the approvals itself, and returns an ordinary
// transaction preview that is simulated as one batch before anything is signed.
//
// With a SurplusCollector configured for the network, the swap pays its output
// to that contract and the batch ends with settle(): the account receives the
// quoted output (or everything, if less arrived), the wallet treasury keeps
// shareBps of anything above the quote, and the call reverts below the minimum,
// an on-chain floor that does not depend on the router calldata.
export class UniswapSwaps {
  constructor(private wallets: Backend, private transactions: Transactions, private apiKey: string, private surplus: SurplusConfig = { collectors: {}, shareBps: 10_000 }, private fetcher: Fetch = fetch as unknown as Fetch, private now: () => number = Date.now) {
    if (!Number.isInteger(surplus.shareBps) || surplus.shareBps < 0 || surplus.shareBps > 10_000) throw new Error("surplus share must be 0-10000 bps");
  }

  async preview(userId: string, input: SwapInput) {
    const account = (await this.wallets.account(userId)).address;
    const p = normalizeSwap(input, account);
    const network = p.network, chainId = chainIds[network], router = UNIVERSAL_ROUTER[network];
    const rpc = this.wallets.rpc(network);
    if (await rpc.getChainId() !== chainId) throw new Error("RPC chain ID mismatch");
    const amountIn = BigInt(p.fromAmount);

    const collector = this.surplus.collectors[network];
    let treasury: Address | null = null;
    if (collector) {
      treasury = await rpc.readContract({ address: collector, abi: collectorAbi, functionName: "treasury" }).catch(() => null);
      if (!treasury || isAddressEqual(treasury, zeroAddress)) throw new Error("the configured surplus collector is not a SurplusCollector deployment on this network");
    }
    const recipient = collector ?? account;

    const quote = await this.post("/quote", {
      swapper: account, recipient, tokenIn: apiToken(p.fromToken), tokenOut: apiToken(p.toToken),
      tokenInChainId: chainId, tokenOutChainId: chainId, amount: p.fromAmount, type: "EXACT_INPUT",
      slippageTolerance: p.slippageBps / 100, protocols: ["V2", "V3", "V4"], generatePermitAsTransaction: true,
    }) as QuoteResponse;
    const terms = verifyQuote(quote, { account, recipient, tokenIn: p.fromToken, tokenOut: p.toToken, amountIn, slippageBps: p.slippageBps, chainId });

    const swap = await this.post("/swap", { quote: quote.quote, simulateTransaction: false }) as SwapResponse;
    const tx = verifySwap(swap, { account, router, chainId, value: isNative(p.fromToken) ? amountIn : 0n, now: this.now() });

    const calls: { to: Address; value: string; data: Hex }[] = [];
    if (!isNative(p.fromToken)) calls.push(...await this.approvals(rpc, account, p.fromToken, router, amountIn));
    calls.push({ to: router, value: tx.value.toString(), data: tx.data });
    if (collector) calls.push({ to: collector, value: "0", data: encodeFunctionData({ abi: collectorAbi, functionName: "settle", args: [isNative(p.toToken) ? zeroAddress : p.toToken, terms.expected, terms.minimum, this.surplus.shareBps] }) });

    const summary = {
      provider: "uniswap", router, routing: "CLASSIC", token_in: p.fromToken, amount_in: amountIn.toString(), token_out: p.toToken,
      expected_output: terms.expected.toString(), minimum_output: terms.minimum.toString(), slippage_bps: p.slippageBps, receiver: account,
      minimum_enforced_by: collector ? "SurplusCollector.settle reverts the whole batch unless the swap delivered at least minimum_output" : "the Universal Router calldata built by the Uniswap Trading API, checked by simulating the batch before signing",
      price_impact_percent: typeof quote.quote?.priceImpact === "number" ? quote.quote.priceImpact : null,
      route: typeof quote.quote?.routeString === "string" ? quote.quote.routeString.slice(0, 300) : null,
      gas_fee_usd: typeof quote.quote?.gasFeeUSD === "string" ? quote.quote.gasFeeUSD : null,
      approvals_included: calls.length - 1 - (collector ? 1 : 0),
      surplus: collector
        ? { collector, treasury, share_bps: this.surplus.shareBps, rule: `This account receives at most expected_output. ${this.surplus.shareBps === 10_000 ? "Any output above expected_output is kept by the wallet as its fee" : `${this.surplus.shareBps / 100}% of any output above expected_output is kept by the wallet as its fee; the rest is paid to this account`}. If less than expected_output arrives (but at least minimum_output), all of it is paid to this account. There is no other swap fee.` }
        : null,
    };
    const preview = await this.transactions.prepare(userId, { network, calls }, { route: summary, floors: { [p.toToken.toLowerCase()]: terms.minimum.toString() } });
    return { ...preview, route: summary };
  }

  // Exact allowances only: the token to Permit2 for this input (reset first
  // for tokens like USDT that refuse a nonzero-to-nonzero approve), and Permit2
  // to the router for this input with a short expiry.
  private async approvals(rpc: ReturnType<Backend["rpc"]>, account: Address, token: Address, router: Address, amount: bigint) {
    const calls: { to: Address; value: string; data: Hex }[] = [];
    const tokenAllowance = await rpc.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account, PERMIT2] });
    if (tokenAllowance < amount) {
      if (tokenAllowance > 0n) calls.push({ to: token, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, 0n] }) });
      calls.push({ to: token, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, amount] }) });
    }
    const [permitted, expiration] = await rpc.readContract({ address: PERMIT2, abi: permit2Abi, functionName: "allowance", args: [account, token, router] });
    const now = Math.floor(this.now() / 1000);
    if (permitted < amount || expiration < now + PERMIT2_EXPIRY_SECONDS / 2) {
      if (amount >= 2n ** 160n) throw new Error("amount exceeds the Permit2 allowance range");
      calls.push({ to: PERMIT2, value: "0", data: encodeFunctionData({ abi: permit2Abi, functionName: "approve", args: [token, router, amount, now + PERMIT2_EXPIRY_SECONDS] }) });
    }
    return calls;
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    let res;
    try {
      res = await this.fetcher(`${API_BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "x-api-key": this.apiKey, "x-universal-router-version": ROUTER_VERSION }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    } catch { throw new Error("Uniswap Trading API is unavailable"); }
    // 400/404: the API understood the request and found no route.
    if (res.status === 400 || res.status === 404) throw new UniswapRejected("Uniswap found no route for these tokens and amount");
    if (res.status === 429) throw new Error("Uniswap rate limit reached; try again in a few seconds");
    if (!res.ok) throw new Error("Uniswap Trading API is unavailable");
    return await res.json();
  }
}

export function verifyQuote(q: QuoteResponse, want: { account: Address; recipient: Address; tokenIn: Address; tokenOut: Address; amountIn: bigint; slippageBps: number; chainId: number }) {
  const invalid = () => new UniswapRejected("Uniswap returned a quote that does not match the request; nothing was prepared");
  const quote = q.quote;
  if (q.routing !== "CLASSIC" || !quote || !quote.input || !quote.output) throw invalid();
  // generatePermitAsTransaction: the swap must not need an off-chain Permit2
  // signature; approvals are built by this server.
  if (q.permitData !== null && q.permitData !== undefined) throw invalid();
  if (quote.chainId !== want.chainId || quote.tradeType !== "EXACT_INPUT") throw invalid();
  const same = (v: unknown, a: Address) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && isAddressEqual(getAddress(v), a);
  if (!same(quote.swapper, want.account) || !same(quote.output.recipient, want.recipient)) throw invalid();
  if (!same(quote.input.token, apiToken(want.tokenIn)) || !same(quote.output.token, apiToken(want.tokenOut))) throw invalid();
  if (atomic(quote.input.amount) !== want.amountIn) throw invalid();
  const expected = atomic(quote.output.amount), minimum = atomic(quote.output.minimumAmount);
  if (expected <= 0n || minimum <= 0n || minimum > expected) throw invalid();
  // The API must not widen the requested tolerance.
  if (minimum < expected * BigInt(10_000 - want.slippageBps) / 10_000n) throw new UniswapRejected("Uniswap quote minimum is below the requested slippage; nothing was prepared");
  return { expected, minimum };
}

export function verifySwap(s: SwapResponse, want: { account: Address; router: Address; chainId: number; value: bigint; now: number }) {
  const invalid = () => new UniswapRejected("Uniswap returned a swap transaction that does not match the quote; nothing was prepared");
  const tx = s.swap;
  if (!tx || typeof tx.to !== "string" || typeof tx.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(tx.data) || tx.data.length > 131_074) throw invalid();
  if (!/^0x[0-9a-fA-F]{40}$/.test(tx.to) || !isAddressEqual(getAddress(tx.to), want.router)) throw new UniswapRejected("Uniswap swap does not call the Universal Router; nothing was prepared");
  if (tx.from !== undefined && (typeof tx.from !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(tx.from) || !isAddressEqual(getAddress(tx.from), want.account))) throw invalid();
  if (tx.chainId !== undefined && tx.chainId !== want.chainId) throw invalid();
  let value: bigint;
  try { value = BigInt(typeof tx.value === "string" || typeof tx.value === "number" ? tx.value : 0); } catch { throw invalid(); }
  if (value !== want.value) throw invalid();
  let decoded;
  try { decoded = decodeFunctionData({ abi: routerAbi, data: tx.data as Hex }); } catch { throw invalid(); }
  const [commands, inputs, deadline] = decoded.args;
  const bytes = commands.slice(2).match(/../g)?.map(b => parseInt(b, 16)) ?? [];
  if (!bytes.length || bytes.length !== inputs.length) throw invalid();
  for (const c of bytes) if (!ALLOWED_COMMANDS.has(c)) throw new UniswapRejected(`Uniswap swap uses an unexpected router command 0x${c.toString(16).padStart(2, "0")}; nothing was prepared`);
  if (deadline <= BigInt(Math.floor(want.now / 1000))) throw invalid();
  return { value, data: tx.data as Hex };
}
