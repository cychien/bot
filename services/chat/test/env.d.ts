type ChatEnv = import("../src/env").Env;

declare namespace Cloudflare {
  interface Env extends ChatEnv {}
  interface GlobalProps {
    mainModule: typeof import("../src/index");
    durableNamespaces: "Desk" | "Terminal" | "Screen";
  }
}
