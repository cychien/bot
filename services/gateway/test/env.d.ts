type GatewayEnv = import("../src/env").Env;

declare namespace Cloudflare {
  interface Env extends GatewayEnv { TEST_MIGRATIONS: import("cloudflare:test").D1Migration[] }
  interface GlobalProps {
    mainModule: typeof import("../src/index");
    durableNamespaces: "Ledger" | "Vault" | "MachinePool";
  }
}
