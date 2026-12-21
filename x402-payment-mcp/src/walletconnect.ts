import type { Pool } from "pg";
import type { Config } from "./config.js";
import { DappStore } from "./dapp-store.js";
import type { DappClient, DappService, DappServices } from "./dapps.js";
import { PgKeyValueStorage } from "./walletconnect-storage.js";

export async function startDapps(config: Config, pool: Pool, services: DappServices): Promise<DappService | undefined> {
  if (!config.WALLETCONNECT_PROJECT_ID || !config.WALLET_OPERATION_ENCRYPTION_KEY) return;
  try {
    // Load handlers before opening the relay so no import delays listener registration.
    const [{ Core }, { WalletKit }, { DappService }] = await Promise.all([
      import("@walletconnect/core"),
      import("@reown/walletkit"),
      import("./dapps.js"),
    ]);
    const core = new Core({ projectId: config.WALLETCONNECT_PROJECT_ID, storage: new PgKeyValueStorage(pool, config.WALLET_OPERATION_ENCRYPTION_KEY) as never, logger: "error" });
    const client = await WalletKit.init({ core: core as never, metadata: { name: "AgentLayer Smart Wallet", description: "Hosted smart account; every app request is previewed and confirmed in chat.", url: config.PUBLIC_BASE_URL, icons: [] } }) as unknown as DappClient;
    return new DappService(client, new DappStore(pool), services.wallets, services.transactions, services.signatures);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", event: "walletconnect_start_failed", message: e instanceof Error ? e.message : String(e) }));
    return undefined;
  }
}
