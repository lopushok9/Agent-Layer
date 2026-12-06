import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, recoverTypedDataAddress, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Rewards, rewardAbi } from "../src/rewards.js";

const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const ACCOUNT = "0x00000000000000000000000000000000000000aa" as Address;
const TOKEN = "0x00000000000000000000000000000000000000bb" as Address;
const COLLECTOR = "0x00000000000000000000000000000000000000cc" as Address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

function harness(claimed = 0n, balance = 0n, price = 3000) {
  const logs = [
    { transactionHash: "0x1", logIndex: 0, args: { token: USDC, toTreasury: 30_000n } },           // $0.03
    { transactionHash: "0x2", logIndex: 1, args: { token: ZERO, toTreasury: 10_000_000_000_000n } }, // 1e-5 ETH = $0.03
    { transactionHash: "0x3", logIndex: 0, args: { token: USDC, toTreasury: 0n } },                // no surplus
  ];
  const prepared: any[] = [];
  const rpc: any = {
    getLogs: async (q: any) => { assert.equal(q.address, COLLECTOR); assert.equal(q.args.account, ACCOUNT); return logs; },
    readContract: async (q: any) => q.functionName === "claimed" ? claimed : q.functionName === "balanceOf" ? balance : 18,
  };
  const wallets = { account: async () => ({ address: ACCOUNT }), rpc: () => rpc };
  const rewards = new Rewards(wallets, async (_u, input) => { prepared.push(input); return { operation_id: "op" }; },
    { token: TOKEN, collector: COLLECTOR, signerKey: KEY, fromBlock: 1n, usdPerToken: 0.0003, alchemyKey: null }, async () => price);
  return { rewards, prepared };
}

test("surplus is converted at 1000 ALSR per $0.30", async () => {
  const s: any = await harness().rewards.status("u");
  assert.equal(s.swaps_with_surplus, 2);
  assert.equal(s.surplus_usd, 0.06);
  assert.equal(s.earned, "200");
  assert.equal(s.claimable, "200");
  assert.equal(s.needed_for_next_pack, "800");
});

test("claim preview mints only the unclaimed part with a voucher from the configured signer", async () => {
  const h = harness(50n * 10n ** 18n);
  const r: any = await h.rewards.claimPreview("u");
  assert.equal(r.reward.mints, "150");
  const call = h.prepared[0].calls[0];
  assert.equal(call.to, TOKEN);
  const { args } = decodeFunctionData({ abi: rewardAbi, data: call.data });
  assert.equal(args[0].toLowerCase(), ACCOUNT); assert.equal(args[1], 200n * 10n ** 18n);
  const signer = await recoverTypedDataAddress({
    domain: { name: "AgentLayer Swap Rewards", version: "1", chainId: 8453, verifyingContract: TOKEN },
    types: { Claim: [{ name: "account", type: "address" }, { name: "cumulative", type: "uint256" }] },
    primaryType: "Claim", message: { account: ACCOUNT, cumulative: 200n * 10n ** 18n }, signature: args[2] as `0x${string}`,
  });
  assert.equal(signer, privateKeyToAccount(KEY).address);
});

test("nothing to claim is refused", async () => {
  await assert.rejects(harness(200n * 10n ** 18n).rewards.claimPreview("u"), /No swap rewards/);
});
