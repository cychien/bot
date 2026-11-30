type GatewayEnv = import("../src/env").Env;

declare namespace Cloudflare {
  interface Env extends GatewayEnv {}
  interface GlobalProps {
    mainModule: typeof import("../src/index");
    durableNamespaces: "Ledger";
  }
}
