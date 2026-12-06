type ToolsEnv = import("../src/env").Env;

declare namespace Cloudflare {
  interface Env extends ToolsEnv {}
  interface GlobalProps {
    mainModule: typeof import("../src/index");
    durableNamespaces: "ToolSession";
  }
}
