type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

function head(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 256) return [(major << 5) | 24, length];
  return [(major << 5) | 25, length >> 8, length & 0xff];
}

function cbor(value: Cbor): number[] {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") {
    const text = new TextEncoder().encode(value);
    return [...head(3, text.length), ...text];
  }
  if (value instanceof Uint8Array) return [...head(2, value.length), ...value];
  return [...head(5, value.size), ...[...value].flatMap(([k, v]) => [...cbor(k), ...cbor(v)])];
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(text: string): Uint8Array {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4)), (c) => c.charCodeAt(0));
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function derInteger(raw: Uint8Array): number[] {
  let i = 0;
  while (i < raw.length - 1 && raw[i] === 0) i++;
  const body = [...raw.slice(i)];
  if (body[0] & 0x80) body.unshift(0);
  return [0x02, body.length, ...body];
}

function der(signature: Uint8Array): Uint8Array {
  const body = [...derInteger(signature.slice(0, 32)), ...derInteger(signature.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}

const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

/** A platform authenticator in software: one ES256 credential, honest about whether it verified the user. */
export class SoftAuthenticator {
  private counter = 0;

  private constructor(
    private readonly keys: CryptoKeyPair,
    readonly id: Uint8Array,
    private readonly verifiesUser: boolean,
  ) {}

  static async create(verifiesUser = true): Promise<SoftAuthenticator> {
    const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    return new SoftAuthenticator(keys, crypto.getRandomValues(new Uint8Array(16)), verifiesUser);
  }

  private async authData(rpId: string, attested: boolean): Promise<Uint8Array> {
    this.counter += 1;
    const flags = UP | (this.verifiesUser ? UV : 0) | (attested ? AT : 0);
    const count = [(this.counter >>> 24) & 0xff, (this.counter >>> 16) & 0xff, (this.counter >>> 8) & 0xff, this.counter & 0xff];
    const base = [...(await sha256(new TextEncoder().encode(rpId))), flags, ...count];
    if (!attested) return new Uint8Array(base);
    const jwk = (await crypto.subtle.exportKey("jwk", this.keys.publicKey)) as JsonWebKey;
    const cose = cbor(new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, fromB64url(jwk.x!)], [-3, fromB64url(jwk.y!)]]));
    return new Uint8Array([...base, ...new Uint8Array(16), this.id.length >> 8, this.id.length & 0xff, ...this.id, ...cose]);
  }

  private clientData(type: string, challenge: string, origin: string): Uint8Array {
    return new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  async register(options: { challenge: string; rp: { id?: string } }, origin: string) {
    const rpId = options.rp.id ?? new URL(origin).hostname;
    const attestation = cbor(new Map<string, Cbor>([["fmt", "none"], ["attStmt", new Map()], ["authData", await this.authData(rpId, true)]]));
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64url(this.clientData("webauthn.create", options.challenge, origin)), attestationObject: b64url(new Uint8Array(attestation)), transports: ["internal"] },
    };
  }

  async assert(options: { challenge: string; rpId?: string }, origin: string) {
    const rpId = options.rpId ?? new URL(origin).hostname;
    const authData = await this.authData(rpId, false);
    const clientData = this.clientData("webauthn.get", options.challenge, origin);
    const signed = new Uint8Array([...authData, ...(await sha256(clientData))]);
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.keys.privateKey, signed));
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64url(clientData), authenticatorData: b64url(authData), signature: b64url(der(signature)) },
    };
  }
}
