import { encodeFunctionData, erc20Abi, formatUnits, getAddress, parseAbiItem, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// Swap-surplus rewards. Every Uniswap swap that fills above its quote sends the
// surplus through the SurplusCollector, which logs Settled(account, token, ...,
// toTreasury). The account earns reward tokens worth that surplus in USD at a
// fixed rate (default 1000 tokens = $0.30). The backend signer issues a
// cumulative voucher and the account mints the difference itself with
// RewardToken.claim. Reward tokens pay for inference packs over x402.

export const settledEvent = parseAbiItem("event Settled(address indexed account, address indexed token, uint256 received, uint256 expected, uint256 toAccount, uint256 toTreasury)");
export const rewardAbi = [
  parseAbiItem("function claim(address account, uint256 cumulative, bytes signature) returns (uint256)"),
  parseAbiItem("function claimed(address account) view returns (uint256)"),
] as const;

const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WETH_BASE = "0x4200000000000000000000000000000000000006";
const DECIMALS = 18;

export interface RewardsConfig {
  token: Address;
  collector: Address;
  signerKey: Hex;
  fromBlock: bigint;
  usdPerToken: number;
  alchemyKey: string | null;
}
type Wallets = { account(userId: string): Promise<{ address: Address }>; rpc(network: "base"): PublicClient };
type Prepare = (userId: string, input: { network: "base"; calls: { to: Address; value: string; data: Hex }[] }) => Promise<unknown>;
export type PriceUsd = (token: Address) => Promise<number | null>;

export class Rewards {
  private readonly signer;
  // USD value of each Settled log once priced, so a later price move never
  // lowers what an account has already earned.
  private readonly valued = new Map<string, number>();

  constructor(private readonly wallets: Wallets, private readonly prepare: Prepare, private readonly config: RewardsConfig, private readonly price: PriceUsd = alchemyPrice(config.alchemyKey)) {
    this.signer = privateKeyToAccount(config.signerKey);
  }

  async status(userId: string) {
    const { address } = await this.wallets.account(userId);
    const rpc = this.wallets.rpc("base");
    const [earned, claimed, balance] = await Promise.all([
      this.earned(rpc, address),
      rpc.readContract({ address: this.config.token, abi: rewardAbi, functionName: "claimed", args: [address] }),
      rpc.readContract({ address: this.config.token, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
    ]);
    const claimable = earned.cumulative > claimed ? earned.cumulative - claimed : 0n;
    const packTokens = 1000n * 10n ** BigInt(DECIMALS);
    const toPack = balance + claimable >= packTokens ? 0n : packTokens - balance - claimable;
    return {
      network: "base", account: address, reward_token: this.config.token, symbol: "ALSR", decimals: DECIMALS,
      rate: `1000 ALSR = $${(1000 * this.config.usdPerToken).toFixed(2)} of swap surplus`,
      surplus_usd: round(earned.usd), swaps_with_surplus: earned.swaps,
      earned: human(earned.cumulative), claimed: human(claimed), claimable: human(claimable), balance: human(balance),
      needed_for_next_pack: human(toPack),
      next_step: claimable > 0n ? "rewards_claim_preview mints the claimable tokens to this account" : balance >= packTokens ? "pay an inference pack priced in ALSR with x402_preview / x402_pay" : "swap with swap_preview; fills above the quote earn ALSR",
    };
  }

  async claimPreview(userId: string) {
    const { address } = await this.wallets.account(userId);
    const rpc = this.wallets.rpc("base");
    const [earned, claimed] = await Promise.all([this.earned(rpc, address), rpc.readContract({ address: this.config.token, abi: rewardAbi, functionName: "claimed", args: [address] })]);
    if (earned.cumulative <= claimed) throw new Error("No swap rewards to claim yet");
    const signature = await this.voucher(address, earned.cumulative);
    const data = encodeFunctionData({ abi: rewardAbi, functionName: "claim", args: [address, earned.cumulative, signature] });
    const preview = await this.prepare(userId, { network: "base", calls: [{ to: this.config.token, value: "0", data }] });
    return { reward: { mints: human(earned.cumulative - claimed), symbol: "ALSR", to: address, cumulative: human(earned.cumulative) }, preview, next_step: "show the preview; after confirmation call transaction_execute with its operation_id" };
  }

  voucher(account: Address, cumulative: bigint) {
    return this.signer.signTypedData({
      domain: { name: "AgentLayer Swap Rewards", version: "1", chainId: 8453, verifyingContract: this.config.token },
      types: { Claim: [{ name: "account", type: "address" }, { name: "cumulative", type: "uint256" }] },
      primaryType: "Claim", message: { account, cumulative },
    });
  }

  private async earned(rpc: PublicClient, account: Address) {
    const logs = await rpc.getLogs({ address: this.config.collector, event: settledEvent, args: { account }, fromBlock: this.config.fromBlock, toBlock: "latest", strict: true });
    let usd = 0, swaps = 0;
    for (const log of logs) {
      if (log.args.toTreasury === 0n) continue;
      const id = `${log.transactionHash}:${log.logIndex}`;
      let value: number | null | undefined = this.valued.get(id);
      if (value === undefined) {
        value = await this.usd(rpc, log.args.token, log.args.toTreasury);
        if (value === null) continue;
        this.valued.set(id, value);
      }
      usd += value; swaps++;
    }
    const cumulative = BigInt(Math.floor(usd / this.config.usdPerToken * 1e6)) * 10n ** BigInt(DECIMALS - 6);
    return { usd, swaps, cumulative };
  }

  private async usd(rpc: PublicClient, token: Address, amount: bigint): Promise<number | null> {
    const t = token.toLowerCase();
    if (t === USDC_BASE) return Number(formatUnits(amount, 6));
    const priced = t === zeroAddress ? getAddress(WETH_BASE) : token;
    const decimals = t === zeroAddress ? 18 : await rpc.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });
    const price = await this.price(priced);
    return price === null ? null : Number(formatUnits(amount, decimals)) * price;
  }
}

function human(v: bigint) { return formatUnits(v, DECIMALS); }
function round(v: number) { return Math.round(v * 1e6) / 1e6; }

export function alchemyPrice(key: string | null, fetcher: typeof fetch = fetch): PriceUsd {
  return async token => {
    if (!key) return null;
    try {
      const res = await fetcher(`https://api.g.alchemy.com/prices/v1/${key}/tokens/by-address`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ addresses: [{ network: "base-mainnet", address: token }] }), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const b: any = await res.json();
      const v = Number((b?.data?.[0]?.prices ?? []).find((x: any) => x?.currency === "usd")?.value);
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch { return null; }
  };
}
