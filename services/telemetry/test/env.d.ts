type TelemetryEnv = import("../src/env").Env;

declare namespace Cloudflare {
  interface Env extends TelemetryEnv {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
  interface GlobalProps {
    mainModule: typeof import("../src/index");
  }
}
