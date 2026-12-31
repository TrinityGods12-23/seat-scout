// Web Push with nothing but WebCrypto: message encryption (RFC 8291) and VAPID (RFC 8292).

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface VapidKeys {
  publicKey: string;
  privateJwk: JsonWebKey;
}

const utf8 = new TextEncoder();
const EC = { name: "ECDH", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", namedCurve: "P-256" } as const;

export function b64url(data: ArrayBuffer | Uint8Array): string {
  let s = "";
  for (const b of new Uint8Array(data as ArrayBuffer)) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function unb64url(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function hkdf(salt: Uint8Array, secret: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey("raw", secret as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt, info } as any;
  return new Uint8Array(await crypto.subtle.deriveBits(params, key, length * 8));
}

export async function createVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey(SIGN, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: b64url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
    privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey,
  };
}

/** `fixed` exists so the test can reproduce the worked example in RFC 8291. */
export async function encrypt(
  text: string,
  keys: Subscription["keys"],
  fixed?: { salt: Uint8Array; pair: CryptoKeyPair },
): Promise<Uint8Array<ArrayBuffer>> {
  const theirs = unb64url(keys.p256dh);
  const pair = fixed?.pair ?? ((await crypto.subtle.generateKey(EC, true, ["deriveBits"])) as CryptoKeyPair);
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const ours = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const theirKey = await crypto.subtle.importKey("raw", theirs, EC, false, []);
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: theirKey } as any, pair.privateKey, 256),
  );

  const secret = await hkdf(unb64url(keys.auth), shared, concat(utf8.encode("WebPush: info\0"), theirs, ours), 32);
  const cek = await hkdf(salt, secret, utf8.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, secret, utf8.encode("Content-Encoding: nonce\0"), 12);

  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    aes,
    concat(utf8.encode(text), new Uint8Array([2])),
  );
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = ours.length;
  return concat(header, ours, new Uint8Array(body));
}

export async function vapidHeader(endpoint: string, subject: string, keys: VapidKeys): Promise<string> {
  const part = (o: object) => b64url(utf8.encode(JSON.stringify(o)));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject };
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const key = await crypto.subtle.importKey("jwk", keys.privateJwk, SIGN, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8.encode(unsigned));
  return `vapid t=${unsigned}.${b64url(sig)}, k=${keys.publicKey}`;
}

const PUSH_HOSTS = [
  "fcm.googleapis.com",
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
];

/**
 * What makes a push address unique. The same one can be spelled many ways (other host, extra query, escapes),
 * so only the letters and digits of its token count.
 */
export function addressKey(endpoint: string): string {
  const url = new URL(endpoint);
  const token = url.hostname.endsWith(".notify.windows.com") ? url.searchParams.get("token") : url.pathname.split("/").pop();
  return decodeURIComponent(token ?? "").replace(/[^a-z0-9]/gi, "");
}

/**
 * Checks a subscription sent by a browser. The host list matters: the server will
 * POST to this address later, so it must not be pointed anywhere else.
 */
export function validSubscription(v: any, devOrigin?: string): v is Subscription {
  if (typeof v?.endpoint !== "string" || v.endpoint.length > 1000) return false;
  if (typeof v.keys?.p256dh !== "string" || typeof v.keys?.auth !== "string") return false;
  try {
    const url = new URL(v.endpoint);
    const known =
      url.protocol === "https:" &&
      !url.port &&
      PUSH_HOSTS.some((h) => (h.startsWith(".") ? url.hostname.endsWith(h) : url.hostname === h));
    if (!known && !(devOrigin && url.origin === devOrigin)) return false;
    return addressKey(v.endpoint) !== "" && unb64url(v.keys.p256dh).length === 65 && unb64url(v.keys.auth).length === 16;
  } catch {
    return false;
  }
}

export type SendResult = "sent" | "gone" | "retry" | "rejected";

export async function send(sub: Subscription, text: string, authorization: string): Promise<SendResult> {
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
        TTL: "900",
        Urgency: "high",
      },
      body: await encrypt(text, sub.keys),
      signal: AbortSignal.timeout(10_000),
    });
    const detail = res.ok ? "" : (await res.text()).slice(0, 200);
    if (res.ok) return "sent";
    if (res.status === 404 || res.status === 410) return "gone";
    console.warn(`push service ${new URL(sub.endpoint).host} answered ${res.status}: ${detail}`);
    return res.status === 429 || res.status >= 500 ? "retry" : "rejected";
  } catch {
    return "retry";
  }
}
