# Hosted Smart Wallet MCP

Managed CDP smart accounts on Ethereum and Base, with Google/GitHub login and
transaction confirmation in chat. Each user has a public smart-account receive
address and an internal CDP-managed EOA owner. The owner address is never a funding
address. This is a fresh wallet namespace: legacy wallets are preserved but are
not imported, swept, renamed or displayed as the new smart wallet.

The service exposes universal ABI/raw contract CALL batches through
`transaction_prepare` -> `transaction_execute` -> `transaction_status`.
Optional Stripe Link remains a separate approved-purchase integration.
Arc tools are removed. Passkeys authenticate users only. Wallet signing remains with CDP.

Base USDC x402 payments initially support **exact/EIP-3009 authorization only**.
Other schemes and SIWx are disabled for this smart-account path until compatibility
is independently established; there is no hidden owner-EOA fallback.

See [SMART_ACCOUNTS.md](SMART_ACCOUNTS.md) for design and source references.

## Universal contract workflow

Request OAuth scopes `x402:pay wallet:transact` (or only `wallet:transact`). The
consent page explicitly describes arbitrary-contract execution. Existing tokens,
refresh grants and personal access tokens retain their existing x402-only scope;
reconnect with the new scope to access contract tools.

1. `smart_wallet_status({network:"base"})` returns the receive address, native
   balance and deployment state. Ethereum uses `network:"ethereum"`.
2. `contract_read` accepts `network`, `to`, `abi`, `function_name`, and `args`.
   Omit `abi` to use the contract's verified ABI (see below). When unavailable,
   standard ERC-20 and ERC-4626 read methods use built-in signatures with
   `abi_source: "standard_abi_unverified"` and a warning; a matching selector
   does not prove the contract implements the standard. Other methods require
   an explicit ABI with output types. Selector guesses alone are never used to
   decode read results. It never signs. Caller-provided ABIs and all returned
   values are untrusted.
3. `transaction_prepare` accepts up to 16 ordered calls on one network. Each call
   is `{to,value,data}` or `{to,value,function_name,args}`; `abi` is optional and
   without it the target's verified ABI (Sourcify/Etherscan, behind proxies)
   encodes the call, so a contract with only a guessed ABI needs an explicit
   one. `value` defaults to `"0"`. All amounts use integer atomic-unit strings. No delegatecall, self-call,
   owner-call, dynamic runtime amount or cross-chain mode is exposed.
4. The service simulates calls sequentially with the smart account as sender and
   persists a user-owned, expiring immutable preview. Show calls, values,
   allowances, simulated asset changes and warnings to the user before approval.
5. After the user's chat confirmation, call `transaction_execute` with the exact
   `operation_id` and a purpose. An invocation trusts the host to obtain consent;
   this is not an independent cryptographic proof of human confirmation.
6. Poll `transaction_status`. It verifies the matching EntryPoint UserOperation
   event rather than treating outer transaction success as execution success.
   `confirmed` means observed inclusion, not irreversible chain finality. When
   receipt boundaries can be verified, `actual` contains on-chain NFT changes
   and actual UserOperation gas cost; a simulated NFT ID is not the actual ID.
7. `transaction_events({operation_id,offset?,limit?,abi?})` reads logs between
   the matched operation's EntryPoint boundaries; it never returns the entire
   shared bundler receipt. The optional caller-supplied event ABI is unverified;
   logs, decoded names and contents are untrusted. Large data is truncated.

Previews annotate the canonical CREATE2 factory's salt, init-code hash and
predicted address, and decode supported Uniswap v4 PositionManager actions or
same-contract `multicall` using a verified ABI. These are display-only hints:
unknown actions remain opaque, and the target's behavior is not established.
`simulation.asset_floors` are checked during resimulation before signing; they
are not enforced on-chain unless the transaction calldata itself does so.

For a single direct Uniswap v4 PositionManager `BURN_POSITION` followed by
`TAKE_PAIR` to this wallet, on Base or Ethereum, the server automatically sets
on-chain minimums before producing the immutable preview. It simulates fee-only
collection and the original burn at the same block, subtracts accrued fees from
the received amounts, applies `received_tolerance_bps` to the principal, and
re-simulates the exact protected call. Existing stricter minimums are kept.
`simulation.onchain_minimums` discloses the principal, fees, final limits and
block. An asset with zero principal or dust rounded down may have a zero minimum,
which offers no on-chain protection for that asset. Liquidity-removal hooks and
other calculation failures fall back to the original, already simulated call;
`simulation.onchain_minimums_unavailable` explicitly warns that automatic
protection was not added. Original simulation or final protected-call simulation
failures still stop the preview. Other
batch layouts and protocols are unchanged and must not be described as having
automatic on-chain minimums. Token transfer traces and external contracts remain
untrusted; verify the resulting calls and amounts before approval.

RPC simulation requires `eth_simulateV1` and fails closed if unavailable. It covers
sequential call effects, not account deployment/signature validation; tx.origin and deployment callbacks can differ; CDP prepares
and validates the UserOperation separately. Asset traces can be incomplete.
Successful simulation does not establish contract safety or future price.

New UserOperations are built locally with viem and sent through the configured
Alchemy bundler. CDP retains the owner keys and signs the exact operation hash.
Gas is paid from the smart account's ETH balance on both Base and Ethereum;
this executor does not request CDP sponsorship or use legacy paymaster settings.
The preview runs the same bundler preparation without signing and records
`simulation.network_fee`: the estimated ERC-4337 prefund and an approved maximum
(2x). Before signing, execution recomputes the prefund as EntryPoint v0.6 does,
refuses anything above that maximum, and requires balance plus EntryPoint
deposit to cover the prefund and call value, so an underfunded account never
produces a signed operation. Unused prefund stays as the account's deposit.

`wallet_operations` binds user/network/address/calls, single-use consumption,
provider hash and idempotency ID. The hash is persisted before owner signing.
Signing/submission timeouts remain `unknown`; never automatically rebuild or resend.
An unresolved operation blocks another execution on the same user's network.
Use status reconciliation; a dropped/not-found provider response does not prove
that a signed operation can never land. A crash in reserved state without a hash
requires operator investigation; no unsafe reset tool is exposed.

Every call in a preview is decoded with the target's verified ABI, so the agent
no longer has to know or supply it. Like explorers and wallets built on
[WhatsABI](https://github.com/shazow/whatsabi) (Otterscan, Rivet), the service
follows proxies by bytecode (EIP-1967, EIP-1822, Safe, ...) to the implementation,
then loads the ABI from Sourcify and, with `ETHERSCAN_API_KEY`, Etherscan v2.
`abi_source` is `verified_sourcify`, `verified_explorer`, or `bytecode_selectors`
when only selector names from public signature databases are available (names
can collide, so this is a labelled hint). A supplied ABI that decodes the same
calldata differently gets a warning; the verified decoding wins. Proxy targets
carry `implementation` and an upgradeability warning. When the Ethereum
Foundation [ERC-7730 clear-signing registry](https://github.com/ethereum/clear-signing-erc7730-registry)
describes the contract, the call also gets `clear_signing` (intent and formatted
fields, rendered by Sourcify's reference library). Registry inclusion is review,
not an audit, and token symbols are read on-chain, so addresses stay visible.
None of this changes calldata or the preview fingerprint. Verification proves
which code runs, not that the protocol address is the one the user meant.
Any protocol can be composed with fixed calls. A CDP managed-swap alternative is
available below; other intent adapters and on-chain permissions are separate extensions.

## Off-chain signatures (EIP-712 and personal_sign)

Many apps never send a transaction for their key step: Permit and Permit2
approvals, CoW/1inch/Seaport orders, Polymarket orders and Sign-In with Ethereum
are signatures. `signature_prepare` takes `typed_data` (the
`eth_signTypedData_v4` object), `message` (UTF-8) or `message_hex` and stores a
single-use, expiring preview with:

- `authorizations`: ERC-2612 and DAI permits, Permit2 allowances and transfers,
  and Seaport orders, each naming spender, token, amount and expiry, the
  signatures Rabby and MetaMask single out because they move funds later;
- SIWE (EIP-4361) parsing, refused for another address, chain or an expired
  message, and for a domain other than the requesting app's when one is known;
- the ERC-7730 typed-data display when the registry describes it.

Typed data for another chain, typed data in this wallet's or its owner's own
domain (including `CoinbaseSmartWalletMessage`), and raw-hash `eth_sign` are
refused. `signature_execute` signs the stored payload once after re-checking its
digest. The Coinbase Smart Wallet signs its replay-safe
`CoinbaseSmartWalletMessage(hash)`, which binds the signature to this account and
chain; viem wraps it in ERC-6492 while the account is undeployed. Before
returning, the signature is checked with viem's universal ERC-1271/ERC-6492
validator. Signatures are returned once and never stored.

## Apps over WalletConnect (optional)

With `WALLETCONNECT_PROJECT_ID` (a [Reown Cloud](https://cloud.reown.com)
project) the smart account joins any dApp that offers WalletConnect, the way
Fireblocks' Web3 Connections join dApps for hosted vaults. The app builds the
calls; the wallet still previews and confirms each one.

1. The user picks WalletConnect in the app and gives the `wc:` URI to the agent:
   `dapp_connect` pairs and returns the proposal with the app's self-declared
   metadata and the WalletConnect Verify result. Known scams and `INVALID`
   origins (metadata domain differs from where the app runs) are refused.
2. `dapp_connect_respond` approves only Base/Ethereum and only the methods a
   smart account can honour: `eth_sendTransaction`, `wallet_sendCalls`,
   `wallet_getCallsStatus`, `wallet_getCapabilities`, `personal_sign`,
   `eth_signTypedData_v4`, `eth_chainId`, `eth_accounts`,
   `wallet_switchEthereumChain`. `eth_sign` and EOA-only methods are refused.
3. App requests are queued (`dapp_requests`). `dapp_request_prepare` turns one into
   the normal `transaction_prepare` or `signature_prepare` preview (verified ABIs,
   simulation, fee ceiling, signature authorizations; SIWE must match the
   verified origin). `dapp_request_execute` runs it once and answers the app:
   the signature, the EIP-5792 bundle id (the operation id, which
   `wallet_getCallsStatus` resolves to status 100/200/400/500 with receipts), or,
   for `eth_sendTransaction`, the transaction hash once a bundle includes the
   UserOperation (`dapp_request_status` finishes later answers).
   `dapp_request_reject` answers 4001.

Read-only methods are answered directly. Malformed requests, a `from` other than
the account, contract deployment and non-optional EIP-5792 capabilities other
than `atomic` are refused with their EIP-1193/EIP-5792 codes. Requests are
deduplicated by session and JSON-RPC id. WalletConnect state lives in
`walletconnect_storage`, AES-256-GCM encrypted per key with
`WALLET_OPERATION_ENCRYPTION_KEY`. Run one replica: a single process owns the relay
connection, and requests that arrive while it is down are not queued here.

## Enso route alternative (optional)

With `ENSO_API_KEY`, `route_preview({network, token_in, amount_in, token_out,
slippage_bps})` asks Enso's Route API (`routingStrategy: "router"`) for one
transaction from any token into any token or position Enso supports: swaps,
vault deposits and withdrawals, lending and LP receipt tokens. Enso's response
is untrusted; the preview is built only if:

- the call targets EnsoRouter `0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf`, whose
  `shortcuts()` must return `0x4Fe93ebC4Ce6Ae4f81601cC7Ce7139023919E003` on-chain
  (same deployment on Ethereum and Base);
- decoded input token and amount (or `msg.value` for ETH) match the request;
- the call sent is always `safeRouteSingle`, which reverts unless the receiver
  gains at least the encoded minimum. The Route API normally answers with
  `routeSingle`, which checks nothing; its shortcut data is re-wrapped into
  `safeRouteSingle` with this account as receiver and Enso's quote minus
  `slippage_bps` as the minimum. A `safeRouteSingle` answer must already name
  this account, the requested output token and a minimum no lower than that.

ERC-20 input gets an exact approval to the router in the same batch (reset to
zero first when a smaller allowance exists, for USDT-style tokens). The result is
an ordinary `transaction_prepare` preview, executed with `transaction_execute`.
Its output floor is stored with the preview: execution accepts a fresh
simulated output down to that on-chain minimum and compares every other token
strictly. Enso's `delegate` strategies need delegatecall and are never used.

NFTs are checked by id, not by viem's balance tracing (which sees an ERC-721
only as a count and misses ERC-1155 entirely): `simulation.nft_changes` lists
every ERC-721 `Transfer` and ERC-1155 `TransferSingle`/`TransferBatch` to or from
the account in the simulated logs. Execution refuses an NFT leaving that the
preview did not show leaving (by token id and amount), or a collection
delivering fewer than previewed; a mint may deliver another id.

`transaction_prepare` takes `minimum_received` (`{token: atomic amount}`) for
the user's own minimum of a token the batch receives, at most its simulated
amount. Chained steps use it for leftover change: the next step spends the
first step's guaranteed amount, the change is whatever the first step returned
above it, and the default 50 bps floor on a few hundred units fails on any price
move, so `"0"` lets it shrink or vanish. Outflows and tokens absent from the
preview stay strict, and a refused execution names the token with its previewed
amount, minimum and new amount.

### NFTs

`wallet_nfts({network, collection?, include_spam?, page_size?, page_key?})`
lists the account's ERC-721 and ERC-1155 NFTs from Alchemy's NFT API
(`getNFTsForOwner`): collection, standard, token id, name, balance and the
OpenSea floor in ETH. Collections Alchemy classifies as spam are excluded
unless `include_spam`. It is a separate call so `wallet_portfolio` never waits
on NFT metadata. Names are deployer-chosen text, cleaned and labelled untrusted.

### History

`wallet_activity({network, limit?, offset?, include_unverified?})` lists the
account's past transactions, newest first, from Alchemy's Transfers API
(`alchemy_getAssetTransfers`, both directions; native, internal, ERC-20,
ERC-721, ERC-1155). A smart account's transactions are sent by bundlers, so a
list of transactions "from" the address misses them; asset movements do not.
Up to 3,000 transfers per direction are read and cached for 30 seconds;
`history_complete: false` says older ones are missing.

- Transfers are grouped per transaction with a heuristic `kind` (send, receive,
  swap, deposit, withdraw, lending, nft_mint, mint_received, burn,
  contract_call, self_transfer) and a static label for well-known
  counterparties (EntryPoints, Morpho Blue, Enso, Permit2); the zero address
  reads as minted/burned.
- ETH sent to the ERC-4337 EntryPoint is the gas prefund
  (`entrypoint_prefund_eth`), not a transfer; the actual fee can be lower.
- Incoming-only transfers of tokens without an Alchemy price (airdropped spam)
  are hidden and counted unless `include_unverified`. Symbols are cleaned to
  ASCII.
- An incoming transfer from an address sharing the first and last four hex
  characters with one the account sent to, or that funded it with ETH, is
  flagged as possible address poisoning and always shown. Zero-value incoming
  transfers are flagged too.

Approvals and calls that move no assets are not in this history. The tool is
registered when Base or Ethereum has an Alchemy RPC URL.

### Names

`name_resolve({network, name} | {network, address})` reads ENS on Ethereum
(Basenames resolve through ENS's universal resolver and CCIP-read). A name
returns the address it holds for the network: its ENSIP-11 chain record, else
its default Ethereum address, with `address_source` saying which. Names are
ENSIP-15 normalised, which refuses mixed-script look-alikes; other non-ASCII
names carry a warning. An address returns its primary name (Basename reverse
record on Base, then ENS) only when that name resolves back to the address.
Previews add `calls[].recipient` (address and verified name) for token
transfers and plain ETH sends; a slow lookup never blocks a preview.

`name_register_preview({name, years, set_primary?})` and
`name_renew_preview({name, years})` build Basename (`name.base.eth`)
transactions on Base against the upgradeable registrar controller
(`0xa7d2…b322`, from the base/basenames README). Registration is one
`register` call paying `registerPrice` in ETH, with address records for
Ethereum and Base (ENSIP-11) on the L2 resolver and, by default, the reverse
record; renewal pays `rentPrice`. The controller refunds excess with a call,
which a smart account can receive. Both return a normal preview for
`transaction_execute`. ENS `.eth` names are refused: ENS v2 (October 2026)
moved registration to a new registry and charges rent in ERC-20.

### Portfolio

`wallet_portfolio({network, min_value_usd?})` answers "what do I hold and what
does it earn" in one call, about two seconds cold and a fraction of that cached.

- Balances, symbols and plain-token USD prices: Alchemy's Portfolio API
  (`assets/tokens/by-address`), one call per account, keyed by the Alchemy RPC
  URL's key. Without an Alchemy URL, or when it fails, Enso's `wallet/balances`.
- Which tokens are DeFi positions, with protocol, APY (base and reward), TVL and
  underlying tokens: Enso `tokens?type=defi`, cached per token for every user
  (5 minutes; 6 hours for tokens that are not positions), so Enso calls grow
  with distinct positions, not with users or calls.
- Prices Alchemy does not have: an Aerodrome/Velodrome v2 LP from its pool's
  reserves and token prices, ERC-4626 shares from `convertToAssets` and the
  asset's price (Alchemy Prices API for tokens the account does not hold).
- A volatile v2 pool (classic `stable()` or MetaDEX `POOL_TYPE()`) without an
  Enso APY gets a fee APR from one day of its `index0`/`index1` fee indexes
  (`apy_source: onchain_fee_index_24h`): six reads instead of a day of logs.
- Tokens with no price that are not positions, and dust below `min_value_usd`,
  are hidden and only counted: airdropped spam names are attacker-chosen text.
  A failing source is reported per position (`apy_error`, `price_error`).

These follow the AgentLayer wallet's portfolio and Morpho readers: dust hidden
by count, value-sorted totals, per-source errors next to the data, base and
reward yield kept apart, short caches.

`wallet_portfolio` also finds vault shares neither the balance index nor Enso
lists, from the account's transfer history (see History): an ERC-20 minted to
the account in a transaction where the account itself sent funds, other than
the EntryPoint gas prefund, is a deposit share. An airdrop can mint a token to
anyone but cannot make the account pay, so spam lookalike vaults never qualify.
Up to 30 such tokens have their balance read on-chain and, when they answer
ERC-4626 `asset()`, are valued with `convertToAssets` (`position.discovered_by:
transfer_history`, protocol unknown, APY null). A short curated list (the Base
Peapods pfWETH-12 vault) is always read on-chain and labelled with its protocol
(`discovered_by: curated`), and also works without history. A failing history
read is reported in `defi_errors` and nulls the net total. Morpho Blue market supply, collateral,
borrow, LTV, liquidation threshold and borrow APY are retrieved from Morpho's
API for the smart account. `total_value_usd` remains the visible wallet-token
total; `defi_totals.net_portfolio_usd` adds Morpho market supply/collateral and
subtracts Morpho debt. It excludes hidden tokens and unsupported non-tokenized
positions. Source errors are reported in `defi_errors`, and an incomplete
valuation returns a null net total instead of assuming zero.

### Protocol catalog and actions

The same key enables three more tools:

- `defi_catalog({network, action?, protocol?})` lists the protocol slugs (and
  their forks) whose `deposit`, `redeem` or `swap` Enso supports on the network,
  with each action's inputs. Inputs the wallet sets itself (`receiver`,
  `onBehalfOf`) or never forwards (`maxAmountOut`, which sends output above a
  limit to Enso's fee receiver) are left out. Cached for six hours.
- `defi_positions({network, underlying_token?, protocol?, min_tvl_usd?,
  min_apy?, sort_by?, offset?, limit?})` searches tokenized positions (vault shares, lending receipt
  tokens, LP tokens) and returns token, protocol, `primary_address`, APY, TVL and
  underlying tokens. Sort by `tvl` (default), `apy` or `apy_base`, descending,
  with missing values last. It fetches at most five Enso pages of 1000 records,
  caches the sample for five minutes, and sorts that sample; `source_complete`
  says whether the source was exhausted and `total` counts valid sampled rows,
  not all markets. `offset`, `limit` (max 50), `next_offset` and `truncated`
  page through the sample. Repeating a query after cache expiry may give a
  different sample. `fetched_at` is our fetch time, not Enso's data timestamp.
  A malformed provider response is an error, not an empty result. Third-party
  data, informational only; an empty result does not prove a market is absent,
  and a position listing does not verify rewards, entry or exit.
- `action_preview({network, protocol, action, token_in, amount_in, token_out,
  primary_address, slippage_bps, pool?})` asks the Bundle API for that one
  action with the `router` strategy. Its answer is the same EnsoRouter
  `routeSingle` as a route and gets the same treatment: input checked,
  re-wrapped into `safeRouteSingle` to this account with the user's minimum,
  exact approval, normal preview.

Borrow, repay and harvest are not offered: through the router the protocol
sees EnsoShortcuts as the caller, so the debt or rewards would belong to Enso's
contract (Enso uses `delegate`, i.e. delegatecall, for them). Use
`transaction_prepare` against the protocol contract instead. All Enso requests
share one queue spaced 1.1 s apart, the free plan's limit of one per second.

## Swaps

With the same `wallet:transact` scope, use `swap_preview` -> `swap_execute` ->
`transaction_status` instead of constructing router ABI/calldata. Supported networks
are Ethereum and Base mainnet.

`swap_preview` asks Enso first (`provider: "enso"`): the same verified
`EnsoRouter.safeRouteSingle` route as `route_preview`, returned as a normal
transaction preview with any exact ERC-20 approval in the same batch and the
minimum output enforced on-chain. Enso aggregates DEXs and other aggregators
and charges no protocol fee; on Base ETH->USDC it returned 0.03-0.07% more than
the best single Uniswap v3 pool and 0.15-0.31% more than CDP, whose swap API
takes 0.15%. `swap_execute` sends such a preview as its prepared calls.

CDP's managed swap below (`provider: "cdp"`) is the fallback when `ENSO_API_KEY`
is not set, Enso cannot route the pair (the reason is in `enso_unavailable`), or
the slippage is 0 bps, which Enso does not accept.

### CDP managed swap

Example `swap_preview` input (1 USDC on Base, output WETH):

```json
{
  "network": "base",
  "from_token": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "to_token": "0x4200000000000000000000000000000000000006",
  "from_amount_atomic": "1000000",
  "slippage_bps": 100
}
```

Use `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` for native ETH. Slippage defaults
to 100 bps (1%) and is limited to 500 bps (5%). No custom recipient or signing
payload is accepted: the user's smart account is always the taker.

The preview uses non-binding `getSwapPrice`, not an executable quote, and shows
expected output, a fixed minimum output, estimated fees and approval requirements.
Confirm these terms in chat. The preview expires after at most five minutes.
`swap_execute` consumes it once, obtains an executable quote, validates it and
signs the bounded Permit2 authorization with the CDP owner, then submits the
explicit UserOperation through viem/Alchemy. The caller does not assemble a route.

The backend checks the quote before signing: a fresh quote must preserve the approved tokens, input, slippage
and output floor. A quote with a lower minimum is rejected before signing and
requires a new preview/confirmation. Quote creation has a deterministic idempotency key. Signed UserOperations are
never automatically rebuilt or resubmitted. This adapter trusts CDP route metadata/calldata to enforce the
quoted net output; it does not independently decode the aggregator route.

ERC-20 Permit2 approval must already exist. When missing, preview returns an exact
`approval_call` to the canonical Permit2 contract, for the input amount only.
Separately preview/confirm it through the transaction builder, wait for confirmation,
then preview the swap again. No approval or unlimited allowance is submitted
silently. Some tokens require approving zero first; use an explicitly confirmed
batch for that token's approval pattern. Native ETH needs no Permit2 approval.
The builder compares fresh simulated per-token deltas with the persisted preview.
Absolute balances may drift (incoming transfers, x402 payments); a changed token
set, a larger outflow or a smaller inflow stops execution before signing.
A swap keeps its confirmed minimum output fixed: execution asks CDP for the
slippage that lands the on-chain minimum on that floor, never above approval.

These are user-directed execution tools: the user chooses the trade parameters
and confirms the exact preview in the host. A preview-only request never approves
an allowance or a swap. Host policies and permissions still apply; publishing an
execution tool cannot guarantee that every client will invoke it. A host refusal
must be distinguished from a CDP/server failure and must not be bypassed through
another tool. This service has no browser page for executing a hosted smart-wallet
swap; `/muse` and `/tokens` manage connection tokens, not swap execution.

Before signing, the executable quote must have complete CDP simulation, no reported
balance/allowance issue, a matching network and bounded Permit2 token/amount/domain.
The price estimate is not the builder's sequential `eth_simulateV1` simulation.
Both RPCs still need to be configured for chain checks and receipt verification.

Permit2 is signed before the executable UserOperation can be prepared. Migration 008 stores
operation kind, approved swap plan and an executable-quote snapshot before that
first signature request. If a response is lost after Permit2 signing, status stays
`unknown` even without a UserOperation hash, and blocks other executions on that
network. Such a case requires operator reconciliation; it must not be retried
automatically. Normal swaps use the existing `transaction_status` and EntryPoint
event verification. Calls and swaps cannot execute through each other's tool.
For legacy operations, `transaction_status` reports the queried CDP `provider_state`, including
`signed` and the prepared-operation expiry. These do not prove onchain execution
or automatically unlock an unresolved operation. Execution failures retain only
allowlisted error categories, HTTP status and UUID correlation IDs in the ledger
and logs; raw provider messages and signatures are never copied to diagnostics.
The unsigned UserOperation (which can contain Permit2 calldata) is stored encrypted,
not returned through MCP.

## Identity model

This service is its own OAuth 2.1 authorization server. Google and GitHub are used only to prove the human's identity; they do not issue MCP access tokens and no external identity-platform infrastructure is required.

The stable database identity is `(provider, provider subject)`. Each identity owns one named CDP smart account and its internal owner EOA. New conversations and devices reconnect to that same wallet after OAuth. Losing a host application's connector session only requires signing in again; it does not lose the wallet. Google and GitHub identities are deliberately not auto-linked by email, so choosing a different provider creates a different wallet in this MVP.

The MCP client receives a 15-minute ES256 access token plus a rotating opaque refresh token. It never receives a CDP credential, private key, wallet secret, or signing capability.

The provider choice uses ordinary links so it works reliably in mobile and embedded browsers. After Google or GitHub verifies the user's identity, the service shows the requesting MCP client's name, return origin, and payment scope and requires an explicit one-time approval. Provider state is signed and bound to the selected provider, and an authorization code is issued only after that final approval, so a login link prepared by another client cannot silently deliver the user's grant to that client. The page immediately displays progress after a tap, and the final POST uses an explicit `303 See Other`. Its CSP permits the form redirect only to the exact registered client origin; this avoids browsers blocking the OAuth callback while retaining a narrow form destination policy. Duplicate approval submissions return the same short-lived PKCE-bound code instead of failing or minting another grant, which makes the redirect reliable in hosts that repeat form navigation.

### Passkeys

The login page also offers **Sign in with a passkey** and **Create an account
with a passkey** (WebAuthn via `@simplewebauthn/server`). A passkey is one more
identity of a user, recorded as provider `passkey` with the credential id as
subject; wallets and their keys are unchanged. Passkeys live in iCloud
Keychain, Google Password Manager or a security key and are unlocked with
Face ID, a fingerprint or the device PIN; user verification is required.

- MCP connections require consent. Invite signup ends on the account page.
- Ceremony challenges are single-use, expire after five minutes and are bound
  to the browser or login request. Backup enrollment also binds to the account session.
- The server checks origin (`PUBLIC_BASE_URL`), RP ID, signature and user
  verification, and stores the public key, counter, transports and whether the
  passkey is synced.
- A new account gets a wallet on first use. In public mode Google/GitHub users can add a
  passkey to their account from the consent page after signing in
  (`Add a passkey for next sign-in`), so a later passkey sign-in reaches the
  same wallet. Keeping the provider login gives a recovery path if every
  device holding the passkey is lost.
- Passkeys are bound to the RP ID: the `PUBLIC_BASE_URL` host by default, or
  `PASSKEY_RP_ID` set to a parent domain (e.g. `agent-layer.tech`) so they keep
  working if the service moves to another subdomain. Choose it before users
  register: changing it later makes existing passkeys unusable.
- Personal access tokens and Link connection still sign in with Google or
  GitHub.

### Usage statistics

Every MCP tool call and every sign-in step is stored in `usage_events`
(migration `015`): tool or event name, user id, OAuth client, success,
latency, and for failures a scrubbed error class (addresses, URLs, emails,
ids and numbers replaced). Tool arguments and results are never stored.
Sign-in events: `google`, `github`, `passkey`, `passkey_register`,
`passkey_add` (with `new_user` when the sign-in created the user),
`consent_allow`, `consent_deny`. Rows older than 400 days are deleted.

Set `STATS_TOKEN` (32+ characters) to enable the aggregated report:

```bash
curl -H "Authorization: Bearer $STATS_TOKEN" "https://wallet.agent-layer.tech/v1/stats?days=30"
```

It returns users (total, new per day, by sign-in method), smart wallets,
DAU/WAU/MAU and daily activity, a funnel (new users → called a tool →
transacted), per-tool calls/users/errors/p50/p95 latency, top errors,
clients, sign-in events, wallet operations by network and status,
signatures and x402 payments (count and USDC). The report contains no user
ids, addresses or emails. Without `STATS_TOKEN` the endpoint answers 404.

The dashboard is at `/stats#<STATS_TOKEN>` (or open `/stats` and paste the
token). The token stays in the URL fragment, which browsers never send to
the server; the page passes it to `/v1/stats` only in the Authorization
header. Charts are inline SVG under the page CSP, no external scripts.

## Payment flow

1. `x402_search` searches CDP Bazaar (default) or Agentic Market and returns each resource's `url`, price, and the provider's untrusted input hint.
2. `x402_preview` takes a `url`: one from search, or any public HTTPS x402 endpoint the user supplied. It reports whether the url is a Bazaar listing, detects the HTTP method (Bazaar hint, then one retry on 405), applies query parameters, caller headers and a JSON or text body, follows redirects through the SSRF guard, performs the unpaid request, selects exact/EIP-3009 authorization, and stores the request together with the provider's `PAYMENT-REQUIRED` challenge. Provider validation errors are returned with a bounded, explicitly untrusted response preview so callers can correct parameters before any payment is signed.
3. `x402_pay` atomically consumes the preview, reserves the user's rolling 24-hour limit when that optional control is enabled, signs the stored challenge, and sends one paid request. Only the amount and recipient shown in the preview can be signed. SIWx is disabled on this smart-account path; it must never sign with the owner EOA identity.

`x402_pay` returns `settled` when the provider reported a settlement, `not_charged` when access was granted without payment, and `unknown` with the provider's reason when a payment was signed but no settlement was reported. A failure before signing is an error stating that nothing was charged.

Previews last `PREVIEW_TTL_SECONDS` (default 600) and each provider request has its own `PAYMENT_TIMEOUT_MS` (default 45000) budget. Caller-supplied headers are stored only until the preview is paid or expires.

New x402 previews are bound to the smart-account payer address. Old previews from
before the wallet transition must be recreated. Batch-settlement, auth-capture,
upto and Permit2 routes are unavailable on the new smart-wallet path.

Spend limits are disabled by default. The existing 1 USDC per-payment and 5 USDC rolling-24-hour controls can be restored with `SPEND_LIMITS_ENABLED=true`; when enabled, `unknown` outcomes remain charged against the daily limit because a timeout after signing can still have settled. A preview can be consumed only once in either mode.

## Link wallet (optional)

The service can connect a user's own [Stripe Link](https://docs.stripe.com/agentic-commerce/agents/link-agent-wallet/oauth) wallet so the agent can request card and bank purchases that the user approves in Link. Link Agent Wallet serves US and Canadian customers. It is enabled when all four variables are set: `LINK_CLIENT_ID`, `LINK_CLIENT_SECRET` (issued by Stripe), `STRIPE_PUBLISHABLE_KEY` (`pk_live_…` from the Stripe dashboard, never a secret key) and `LINK_TOKEN_ENCRYPTION_KEY` (32 random bytes, base64). The redirect URI registered with Stripe must be exactly `https://YOUR_DOMAIN/auth/link/callback`.

Connecting:

1. `link_connect` returns a 10-minute `connect_url` on this domain.
2. The user signs in again with Google or GitHub. The identity must be the one the MCP session belongs to, so a link forwarded to someone else cannot attach their wallet to this account.
3. The service redirects to `login.link.com` with PKCE (S256), a random `state`, and an HttpOnly cookie that binds the callback to this browser.
4. `/auth/link/callback` consumes the single-use attempt, checks the cookie, exchanges the code with the client secret, requires the `payment_methods.agentic` scope, and stores the tokens AES-256-GCM sealed. One Link account per user; switching accounts needs `link_disconnect` first.

Access tokens refresh a minute before expiry under a per-user row lock, because Link rotates refresh tokens. Only `invalid_grant` drops a connection. `link_disconnect` revokes the grant at Link and forgets it only after Link confirms.

Purchasing:

- `link_create_spend_request` always requests approval and needs an idempotency key and a context of at least 100 characters. The user approves at `approval_url`.
- `link_get_spend_request`, `link_update_spend_request` (a new total needs new approval) and `link_cancel_spend_request` follow the request. None of them returns credentials.
- `link_get_pay_token` returns the Link Pay Token of an approved `link_pay_token` request, for Stripe checkouts that accept one. The token is bound to that merchant and amount and expires within 30 minutes.
- Card numbers are never returned. This hosted service has no browser of its own to fill a card form server-side, and putting a PAN in the agent's context would expose it in transcripts.
- `link_status` shows spend limits, verification requirements, and payment methods (brand and last four digits only). `link_shipping_addresses` lists saved addresses.

## OAuth endpoints

- `/.well-known/oauth-protected-resource/mcp`
- `/.well-known/oauth-authorization-server`
- `/oauth/register` (dynamic registration for public clients)
- `/oauth/authorize` (PKCE S256 required)
- `/oauth/token` (authorization code and rotating refresh token)
- `/oauth/revoke`
- `/oauth/jwks`
- `/mcp` (stateless Streamable HTTP)

## Personal access tokens (Meta Muse)

Hosts that store a bearer token in their own credential store instead of
finishing a browser OAuth redirect can use a personal access token. Meta
Muse is the main case: its custom connectors keep the token outside the
agent's runtime and Sentinel injects it at egress, while an OAuth redirect
back to the agent's VM forces the user to copy a code by hand.

1. Open `https://YOUR_DOMAIN/muse` (also `/tokens`) and sign in with Google or
   GitHub — the same identity reaches the same wallet as OAuth clients.
2. Create a token. It is shown once, as `alx402_…`, together with a ready
   prompt for Muse.
3. Send Muse the prompt and enter the token only in Muse's secure credential
   prompt, never in the chat.

Tokens carry the single `x402:pay` scope, expire after
`PERSONAL_TOKEN_TTL_DAYS` (default 90), are capped at
`PERSONAL_TOKEN_MAX_ACTIVE` active tokens per user (default 10), are stored
only as SHA-256 hashes, and can be revoked on the same page with immediate
effect. `/mcp` accepts both personal tokens and OAuth access tokens; the
token-manager sign-in reuses the registered Google/GitHub callbacks with a
distinct signed state type, and its pages use a short-lived form token rather
than cookies.

Set `TEST_DATABASE_URL` to run the Postgres-backed store test
(`tests/store-personal-tokens.test.ts`); it is skipped otherwise.

## Local setup

Requires Node 24 and PostgreSQL.

```bash
cp .env.example .env
npm install
npm run keys
npm run migrate
npm run dev
```

Put the one-line JWK printed by `npm run keys` into `OAUTH_SIGNING_PRIVATE_JWK`. Do not commit `.env`.

Create OAuth applications with these exact callbacks:

- Google: `https://YOUR_DOMAIN/auth/google/callback`
- GitHub: `https://YOUR_DOMAIN/auth/github/callback`

Set `PUBLIC_BASE_URL=https://YOUR_DOMAIN`. For local HTTP only, set `MCP_DANGEROUSLY_ALLOW_INSECURE_ISSUER_URL=true`; never use that setting in production.

## Production build

Run `npm ci` and `npm run build` with Node 24. TypeScript emits the modules used
by the migration script and esbuild bundles the server into `dist/src/server.js`.
Docker and `npm start` use this entry point. The image retains production
dependencies and the rest of `dist/`, including the optional dApp handlers.
WalletConnect and Reown load only when WalletConnect is configured. The dApp
handlers load before the relay starts. If loading fails, the server logs
`walletconnect_start_failed` and continues without dApp tools.
CI builds the Docker image and checks database health, an asset and OAuth discovery.

For a local production smoke test, copy `assets/` and `migrations/` into `dist/`
as in the Dockerfile and use an isolated database. To compare startup without
bundling, run `node dist/src/index.js` with the same environment.

## Railway

Create a new Railway service from this directory and add a PostgreSQL service. Configure every variable from `.env.example`; `DATABASE_URL` can use the Railway Postgres reference. Set `BASE_RPC_URL` and `ETHEREUM_RPC_URL` as service secrets to RPCs supporting eth_simulateV1. Contract reads and previews have no public-RPC fallback. The included Dockerfile builds on Node 24, and `railway.json` runs the migration before deployment.

Generate the signing JWK locally and store it as a Railway secret. Keep the same JWK across redeploys or all current access tokens will become invalid. CDP credentials must be service-level secrets with access only to this MCP.

After deployment, give the MCP host only this URL:

```text
https://YOUR_DOMAIN/mcp
```

The host discovers OAuth metadata, dynamically registers, opens Google/GitHub login, and retains the refresh token in its connector storage. Mobile apps do not need to create or remember an environment variable.

## Production boundaries

- Apply a Railway/network egress policy as a second SSRF barrier. The code requires HTTPS, rejects credentials/custom ports, and uses DNS resolution that rejects private/link-local answers. This matters more now that any public url can be previewed, including each redirect hop.
- Back up Postgres. CDP secures the owner signer keys; the DB contains smart-wallet mappings, operation attempts and OAuth grants. Server credentials can authorize spending; Google/GitHub login is not a financial signature.
- Treat a payment timeout after signing as indeterminate and reconcile by transaction/payment audit data before allowing manual retries.
- The initial migration is intentionally small; use additive numbered migrations after the first production deployment.

## Validation and rollout

Run `npm run check`, `npm test` and `npm run build`. Set `TEST_DATABASE_URL` to an
isolated PostgreSQL database for migration/replay/concurrency integration tests.
Never point test migrations at production.

Before deploying: configure RPCs, verify their chain IDs and eth_simulateV1 support,
validate CDP smart-account deployment and a bounded test transaction on each target
network, and prove exact/EIP-3009 settlement with the intended facilitator. No live
payment or production deployment is implied by passing offline tests.

Migration 007 is additive. Rollback restores the previous application version;
leave smart-wallet and operation records intact. Do not delete wallets or replay
unknown operations. Deploying this branch changes receive addresses and available
payment schemes; communicate that explicitly to connected clients.


## Explicit UserOperations and safe cancellation

Set `WALLET_OPERATION_ENCRYPTION_KEY` to a separately generated 32-byte base64
secret. Keep it in the deployment secret store and retain it for outstanding
operations; changing it without migrating ciphertext prevents reconciliation.
`BASE_BUNDLER_URL` / `ETHEREUM_BUNDLER_URL` optionally override the corresponding
RPC URLs. Alchemy endpoints must support ERC-4337 v0.6 estimation, submission and
receipt lookup in addition to execution RPC. No endpoint can be supplied via MCP.

Before any owner UserOperation signature, migration 009's encrypted ledger record
stores the full unsigned operation, nonce, EntryPoint, chain and preparation block.
The independently computed hash must match the signature and bundler response.
Normal calls and CDP-quoted swaps use nonce key 0; cancellation uses key 1. Account
factory derivation, owner index 0 and EntryPoint are checked before signing.

1. `transaction_cancel_prepare({operation_id: originalId})` creates a separate
   immutable preview of `EntryPoint.incrementNonce(0)` called by the smart account.
   It requires an unresolved original with a verified, decryptable nonce proof.
2. Show the cancellation target and gas implications. After **separate** user
   confirmation call `transaction_cancel_execute({operation_id: cancellationId,
   purpose: "..."})` once. No transfer or swap is retried.
3. Poll `transaction_status` for the cancellation. Inclusion alone does not unlock
   the original: a canonical finalized block must prove nonce advancement. Any
   independently signed Permit2 must have expired in finalized chain time too.
4. Locate the original by nonce: binary-search the block where its nonce advanced
   (archive `getNonce` reads), then read that block's EntryPoint events. If it won
   the race, report its real confirmed/failed result; otherwise mark it
   `cancelled`. Both ledger updates commit atomically. Search failure, reorg,
   unavailable proof, pending finality or valid Permit2 retain the block.

Only cancellations of one bound target may bypass the unresolved-operation guard.
If a cancellation itself stalls, `transaction_cancel_prepare` for the same target
re-signs it at its own lane-1 nonce with fees raised by at least 10%; every version
calls the same incrementNonce, at most one is included, and the others are then
closed. Any operation whose nonce was consumed without its event is released as
`cancelled` once that block is finalized and any Permit2 has expired.
Reservations that crashed before signing, and swaps that never signed their
UserOperation (after Permit2 expiry), are released automatically.
Legacy CDP operations without raw nonce proof cannot be cancelled by these tools.
Expiry of CDP preparation or a swap quote does not substitute for nonce proof.

## One-time wallet replacement helper (disabled)

The operator script `scripts/replace-smart-wallet.ts` and the registry writer
`WalletStore.replaceWallet` are temporarily commented out after the completed
one-time replacement. Running either the source or compiled script exits with an
explicit disabled message before reading input, loading configuration, contacting
CDP or connecting to the database. No environment flag re-enables it; a reviewed
code change is required to restore the retained reference implementation.

Normal first-wallet creation remains available. Existing archived wallet records,
`walletByAddress` history reads, migration 011 and per-address pending-operation
guards remain active. They preserve the already-created wallet and its former
wallet's unresolved operation without resetting signatures or moving funds.
OAuth/PAT scopes and payer binding of existing payment previews are unchanged.

## Private beta

See [INVITES.md](INVITES.md) for admission rules and rollout. Set ACCESS_MODE to
`invite_only` to enable the invite landing page and browser SSO, or `closed` to
stop redemptions while retaining member access. The default `public` keeps
the original login and landing page. No provider callback or MCP URL changes.

Run from a trusted terminal with DATABASE_URL and PUBLIC_BASE_URL for the
intended environment after migration 016. Creation prints secret links once.
Do not log or publish the output. In the runtime image use
`node dist/scripts/invites.js` in place of `npm run invites --`.

```sh
npm run invites -- create --count 10 --days 30 --note friends
npm run invites -- create --uses 25 --days 7 --note partner
npm run invites -- list
npm run invites -- revoke UUID
```

By default a single link admits one account within 30 days. A link can be
forwarded until redeemed. Send it privately. Use a registered sign-in method
when connecting another browser. A matching email on a different
provider does not grant access. In restricted modes existing passkeys can
still sign in to MCP. In invite_only, open /invite#CODE and choose Create account with a passkey.
An existing member can sign in with a passkey from the homepage without a code.
After signup, the MCP URL is available immediately. Under Backup sign-in methods
a passkey owner can optionally add another passkey or link an unused Google or
GitHub identity. Each is an independent way to sign in, not a second factor.
Keep a backup if possible. Without any remaining sign-in method you may lose
access. For another passkey, choose a different device or password manager.
