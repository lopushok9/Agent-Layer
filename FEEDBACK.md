# Uniswap Developer Feedback

Project: **AgentLayer Swap Rewards**. Branch: [`feat/x402-uniswap-swaps`](https://github.com/lopushok9/Agent-Layer/tree/feat/x402-uniswap-swaps). Code: [`x402-payment-mcp/src/uniswap-swaps.ts`](https://github.com/lopushok9/Agent-Layer/blob/72ba41e8b63534ed2ce8a241ea071fea55b1950b/x402-payment-mcp/src/uniswap-swaps.ts).

We moved the swaps in our hosted AI-agent wallet from another aggregator (Enso) to the **Uniswap Trading API** (`/quote` and `/swap`, Universal Router 2.0, `V2`/`V3`/`V4` protocols, Base and Ethereum). Every swap is built for a Coinbase CDP smart account (ERC-4337), simulated, shown to the user and executed only after their confirmation. The swap output goes to our SurplusCollector contract, which pays the user the quoted output and keeps positive slippage. The surplus is then returned to the user as reward tokens they can spend on AI inference.

## What worked well

- **Two calls from intent to calldata.** `/quote` followed by `/swap` with `{ quote }` returns a ready Universal Router `execute` transaction. We wrote no routing code.
- **`recipient` in `/quote`.** This field is what made our design possible. We set the recipient to our SurplusCollector and split the output in the same batch, with no custom hook or router. Quotes did not change with this recipient compared to the swapper's own address. We checked this across 13 Base pairs.
- **`generatePermitAsTransaction: true`.** Smart accounts sign off-chain messages awkwardly (ERC-1271 / ERC-6492). Getting the Permit2 approval as an ordinary transaction, with `permitData: null`, let us put exact approvals into the same UserOperation as the swap.
- **`protocols: ["V2", "V3", "V4"]` and the `x-universal-router-version: 2.0` header** gave us predictable calldata targeting a known router address per chain.
- **Price quality.** Against Enso on 13 Base pairs, from small to large sizes, Uniswap's quoted output was within a median of −6.5 bps and was better in 2 cases.

## Friction we hit

1. **We had to decode `/swap` calldata ourselves to trust it.** An agent wallet must not sign calldata it cannot explain. We decode `execute(commands, inputs, deadline)` and allow only `V3_SWAP_EXACT_IN`, `V2_SWAP_EXACT_IN`, `V4_SWAP`, `WRAP_ETH`, `UNWRAP_WETH`, `SWEEP` and `BALANCE_CHECK_ERC20`, with the allow-revert flag rejected. We also check router, chain, value, from and deadline. A machine-readable description of the commands in the `/swap` response, and a stable published list of commands the API may emit, would make this much less fragile.
2. **The minimum output is not stated next to the calldata.** We take `expected` and `minimum` from the quote and check that the minimum respects our slippage. It would help if `/swap` echoed the exact minimum out and recipient that the calldata enforces, so wallets can bind what they display to what they sign.
3. **Native ETH conventions differ.** The API uses `0x0000…0000` for native ETH, while most wallets and other aggregators use `0xEeee…EEeE`. Accepting both, or a clear note in the docs, would save a mapping layer.
4. **`slippageTolerance` is in percent.** Our tools and most DeFi APIs use bps, so this is an easy off-by-100 mistake. Accepting a `slippageBps` field would remove it.
5. **Coverage gaps cost real output.** On AERO pairs on Base, the quote was 43–67 bps below Enso because most liquidity sits on Aerodrome. We now plan to request quotes from both and take the better one. Either broader venue coverage or a flag in the quote that says "a better external venue likely exists" would help integrators decide.
6. **No built-in positive slippage handling for CLASSIC routes.** We built SurplusCollector to capture fills above the quote. A documented, supported pattern (or an option to route surplus to a fee recipient) would let more wallets offer "you get exactly the quote" pricing instead of a flat fee.
7. **Docs access for automated tooling.** Our coding agent could not fetch the Trading API docs pages and had to verify request and response shapes with live calls. A plain OpenAPI/JSON schema at a stable URL would make agent-driven integrations faster and safer.

## Requests in short

- Machine-readable command descriptions plus enforced `minOut`/`recipient` in the `/swap` response.
- Accept `0xEeee…` for native ETH, and accept slippage in bps.
- An OpenAPI spec at a stable public URL.
- A supported pattern for capturing positive slippage on CLASSIC routes.
