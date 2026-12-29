import { describe, expect, it } from "vitest";
import type { ConnectionInfo } from "../../src/config";
import { credentialInputs, grant } from "../src/keyFields";

type Asked = Pick<ConnectionInfo, "proposal" | "expansion">;
const env = (...vars: string[]): Asked => ({ proposal: { provider: "env", operations: ["run"], reason: "Read your bill.", definition: { vars } } });
const api: Asked = { proposal: { provider: "api", operations: ["request"], reason: "Read your orders.", definition: { host: "api.shop.example", auth: "bearer" } } };

describe("the fields for a key", () => {
  it("are named as the service names them, not as programs do", () => {
    const labels = (...vars: string[]) => credentialInputs(env(...vars)).map(({ label }) => label);
    expect(labels("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION")).toEqual(["AWS access key ID", "AWS secret access key", "AWS region"]);
    expect(labels("CLOUDFLARE_API_TOKEN", "DATABASE_URL", "GOOGLE_CREDENTIALS_JSON", "TOKEN")).toEqual(["Cloudflare API token", "Database URL", "Google credentials JSON", "Token"]);
    expect(credentialInputs(api).map(({ label }) => label)).toEqual(["API key or token"]);
  });

  it("take a region of a few letters and a private key of many lines for programs, and a key alone for requests", () => {
    expect(credentialInputs(env("AWS_REGION"))).toMatchObject([{ key: "AWS_REGION", min: 1, max: 16_384 }]);
    expect(credentialInputs(api)).toMatchObject([{ key: "token", min: 8, max: 4096 }]);
  });

  it("go to the gateway under the names that the bot asked for", () => {
    const secrets = { AWS_ACCESS_KEY_ID: "AKIAGARDEN" };
    expect(grant(env("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"), secrets)).toEqual({
      op: "connect", provider: "env", operations: ["run"], definition: { vars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] }, secret: secrets,
    });
    expect(grant({ proposal: { provider: "stripe", operations: ["balance"], reason: "Read your balance.", definition: undefined } }, { credential: "rk_live_garden" })).toMatchObject({ secret: "rk_live_garden" });
  });
});
