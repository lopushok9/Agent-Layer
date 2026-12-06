import type { ManagedSwapService } from "./managed-swaps.js";
import { type SwapInput } from "./swap-plan.js";
import type { TransactionService } from "./transactions.js";
import type { UniswapSwaps } from "./uniswap-swaps.js";
import { publicWalletError } from "./wallet-errors.js";

type Cdp = Pick<ManagedSwapService, "preview" | "execute"> & Partial<Pick<ManagedSwapService, "operation">>;
type Uniswap = Pick<UniswapSwaps, "preview">;
type Transactions = Pick<TransactionService, "execute">;

// Uniswap attempts per swap_preview before CDP's managed swap takes over.
export const UNISWAP_ATTEMPTS = 2;

// swap_preview / swap_execute. The Uniswap Trading API is asked first: its
// preview is an ordinary transaction preview (exact approvals, the Universal
// Router call and, when configured, the SurplusCollector settle in one batch,
// simulated together). Two failed attempts in a row fall back to CDP's managed
// swap, as does a missing Uniswap configuration.
export class Swaps {
  constructor(private cdp: Cdp, private uniswap?: Uniswap, private transactions?: Transactions, private pause: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms))) {}

  async preview(userId: string, input: SwapInput) {
    let uniswapError: string | null = null;
    if (this.uniswap) {
      for (let attempt = 1; attempt <= UNISWAP_ATTEMPTS; attempt++) {
        try {
          const r = await this.uniswap.preview(userId, input);
          return { ...r, provider: "uniswap", next_step: "Show the route: input, expected and minimum output, price impact, the exact approvals in the batch, the surplus rule (route.surplus) and the simulated asset changes. After the user confirms this exact preview, call swap_execute once with operation_id and purpose." };
        } catch (e) {
          uniswapError = publicWalletError(e).message;
          if (attempt < UNISWAP_ATTEMPTS) await this.pause(500);
        }
      }
    }
    const r = await this.cdp.preview(userId, input);
    return { ...r, provider: "cdp", ...(uniswapError ? { uniswap_unavailable: uniswapError } : {}) };
  }

  // A Uniswap preview (or an Enso swap route) is an ordinary prepared
  // operation; a CDP swap is a managed swap operation. Enso protocol actions
  // stay with transaction_execute.
  async execute(userId: string, id: string, purpose: string) {
    const op = await this.cdp.operation?.(userId, id);
    const route = op && op.kind !== "swap" ? (op.simulation as { route?: { provider?: unknown; protocol?: unknown } }).route : undefined;
    if (route) {
      const swapRoute = route.provider === "uniswap" || (route.provider === "enso" && route.protocol === undefined);
      if (!swapRoute || !this.transactions) throw new Error("this operation is not a swap preview; use transaction_execute");
      return this.transactions.execute(userId, id, purpose);
    }
    return this.cdp.execute(userId, id, purpose);
  }
}
