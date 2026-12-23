import { relay } from "./relay.ts";

const secret = process.env.RELAY_SECRET?.trim();
if (!secret || secret.length < 32) {
  console.error("egress: RELAY_SECRET must be set, at least 32 characters");
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8080);
relay({ secret, instance: process.env.FLY_MACHINE_ID, timing: (sample) => console.log(JSON.stringify(sample)) }).listen(port, "::", () => console.log(`egress: relaying to chatgpt.com on :${port}`));
