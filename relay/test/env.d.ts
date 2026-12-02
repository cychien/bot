type RelayEnv = import("../src/env").Env;

declare namespace Cloudflare {
  interface Env extends RelayEnv {}
  interface GlobalProps {
    mainModule: typeof import("../src/index");
    durableNamespaces: "RepoHub" | "Inbox";
  }
}
