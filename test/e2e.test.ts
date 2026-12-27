// Runs the real Worker locally against a stand-in for ASU and for a push service,
// then fills and opens a class and reads the encrypted alert the way a browser would.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { asuRow } from "./fixtures.ts";

const APP = "http://127.0.0.1:8799";
let taken = 125;
let blip = false;
let asuFails = false;
let checks = 0;
let pushStatus: number[] = [];
const mails: any[] = [];
const pushes: { path: string; body: Buffer; headers: any }[] = [];

const mock = createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  if (url.pathname.startsWith("/push/")) {
    const parts: Buffer[] = [];
    req.on("data", (p) => parts.push(p)).on("end", () => {
      const status = pushStatus.shift() ?? 201;
      if (status === 201) pushes.push({ path: url.pathname, body: Buffer.concat(parts), headers: req.headers });
      res.writeHead(status).end();
    });
    return;
  }
  if (url.pathname === "/mail") {
    let text = "";
    req.on("data", (p) => (text += p)).on("end", () => { mails.push(JSON.parse(text)); res.writeHead(201).end("{}"); });
    return;
  }
  if (asuFails) return void res.writeHead(500).end();
  if (url.pathname === "/terms") {
    return void res.end(JSON.stringify({ currentTerm: [{ value: "2271" }], fullList: [{ value: "2274", label: "Summer 2027" }, { value: "2271", label: "Spring 2027" }, { value: "2267", label: "Fall 2026" }] }));
  }
  const nbr = url.searchParams.get("keywords") ?? "12440";
  if (url.searchParams.get("term") === "2274") {
    return void res.end(JSON.stringify({ classes: [asuRow({ nbr, term: "2274" })], total: { value: 1 } }));
  }
  let now = taken;
  if (nbr === "12440") {
    checks++;
    if (blip) { now = 124; blip = false; }
  }
  const rows = nbr === "99999" ? [] : [asuRow({ nbr, taken: now, deadline: nbr === "11111" ? "2020-01-01 00:00:00.0" : undefined })];
  res.end(JSON.stringify({ classes: rows, total: { value: rows.length } }));
});

let app: ChildProcess;
let mockOrigin = "";

function browser() {
  const id = randomUUID();
  const ecdh = createECDH("prime256v1");
  const pub = ecdh.generateKeys();
  const auth = randomBytes(16);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(APP + path, { method, headers: { "X-Device": id }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: (await res.json()) as any };
  };
  const decrypt = (b: Buffer) => {
    const theirs = b.subarray(21, 86);
    const info = Buffer.concat([Buffer.from("WebPush: info\0"), pub, theirs]);
    const secret = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(theirs), auth, info, 32));
    const salt = b.subarray(0, 16);
    const key = Buffer.from(hkdfSync("sha256", secret, salt, "Content-Encoding: aes128gcm\0", 16));
    const iv = Buffer.from(hkdfSync("sha256", secret, salt, "Content-Encoding: nonce\0", 12));
    const d = createDecipheriv("aes-128-gcm", key, iv);
    d.setAuthTag(b.subarray(-16));
    const plain = Buffer.concat([d.update(b.subarray(86, -16)), d.final()]);
    return JSON.parse(plain.subarray(0, -1).toString());
  };
  const sub = () => ({ endpoint: `${mockOrigin}/push/${id}`, keys: { p256dh: pub.toString("base64url"), auth: auth.toString("base64url") } });
  return { id, call, decrypt, sub, got: () => pushes.filter((p) => p.path.endsWith(id)) };
}

async function until(what: string, ok: () => boolean | Promise<boolean>, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) if (await ok()) return;
  assert.fail(`Timed out waiting for ${what}`);
}

before(async () => {
  await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
  mockOrigin = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  for (const k of Object.keys(env)) if (/^https?_proxy$/i.test(k)) delete env[k];
  app = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--port", "8799", "--ip", "127.0.0.1",
    "--persist-to", mkdtempSync(join(tmpdir(), "seat-")), "--var", `ASU_API:${mockOrigin}`, "--var", `DEV_PUSH_ORIGIN:${mockOrigin}`, "--var", "DEV_SPEED:6",
    "--var", `DEV_MAIL_API:${mockOrigin}/mail`, "--var", "BREVO_API_KEY:test", "--var", "MAIL_FROM:from@example.com", "--var", `SITE_URL:${APP}`],
    { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  app.stdout!.on("data", (d) => (log += d));
  app.stderr!.on("data", (d) => (log += d));
  await until("the app to start", () => fetch(`${APP}/api/config`).then((r) => r.ok, () => false)).catch((e) => { console.log(log); throw e; });
});
after(() => { if (app?.pid) process.kill(-app.pid); mock.close(); mock.closeAllConnections(); });

test("a full class opens and everyone watching hears about it once", async () => {
  const [a, b] = [browser(), browser()];
  assert.deepEqual((await a.call("GET", "/api/config")).data.terms.map((t: any) => t.label), ["Spring 2027", "Summer 2027"]);
  const both = (await a.call("GET", "/api/search?q=12440")).data;
  assert.deepEqual(both.sections.map((s: any) => [s.term, s.nbr]), [["2274", "12440"], ["2271", "12440"]], "every open semester, newest first");
  assert.match(both.sections[0].link, /term=2274$/);
  assert.deepEqual((await a.call("GET", "/api/search?q=11111")).data.sections.map((s: any) => s.term), ["2274"], "ended sections are left out");
  assert.equal((await a.call("POST", "/api/watches", { term: "2271", nbr: "12440" })).status, 409, "needs notifications first");
  for (const x of [a, b]) {
    assert.equal((await x.call("PUT", "/api/device", x.sub())).status, 200);
    const { data } = await x.call("POST", "/api/watches", { term: "2271", nbr: "12440" });
    assert.equal(data.watches[0].open, 0);
  }
  assert.equal((await a.call("POST", "/api/watches", { term: "2271", nbr: "99999" })).status, 404);
  assert.equal((await a.call("POST", "/api/watches", { term: "2271", nbr: "11111" })).status, 409, "registration over");
  assert.equal((await a.call("PUT", "/api/device", { ...a.sub(), endpoint: "https://evil.example/x" })).status, 400);

  // Someone who uses email only: nothing works until the address is confirmed.
  const c = browser();
  const watching = { term: "2271", nbr: "12440" };
  assert.equal((await c.call("PUT", "/api/email", { address: "nope" })).status, 400);
  assert.equal((await c.call("PUT", "/api/email", { address: "c@example.com" })).data.email.confirmed, false);
  assert.equal((await c.call("POST", "/api/watches", watching)).status, 409);
  const token = /confirm=(\w+)/.exec(mails[0].textContent)![1];
  assert.equal((await fetch(`${APP}/email?confirm=${token}`)).status, 200);
  assert.equal((await c.call("GET", "/api/state")).data.email.confirmed, false, "opening the link alone changes nothing");
  assert.equal((await c.call("POST", "/api/test/email")).status, 409, "no test email before confirming");
  assert.equal((await c.call("POST", `/api/email/confirm?token=${token}`)).status, 200);
  assert.equal((await c.call("POST", "/api/test/email")).status, 200);
  assert.deepEqual([mails[1].to, mails[1].subject], [[{ email: "c@example.com" }], "Test: CSE 110 has 2 seats open"]);
  assert.equal((await c.call("POST", "/api/test/email")).status, 429, "one test email a day");
  assert.equal((await c.call("POST", "/api/watches", watching)).data.watches.length, 1);
  assert.equal((await c.call("POST", "/api/email/confirm?token=wrong")).status, 404);

  // One bad reading must not wake anyone.
  let seen = checks;
  blip = true;
  await until("the blip to be rechecked", () => !blip && checks >= seen + 2);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(pushes.length, 0);

  // An ASU outage must not look like a change either.
  asuFails = true;
  await until("the outage to show", async () => (await a.call("GET", "/api/state")).data.asuDown, 120);
  asuFails = false;
  assert.equal(pushes.length, 0);

  // A real opening, with a push service that fails the first time.
  pushStatus = [503];
  taken = 123;
  await until("both alerts", () => a.got().length === 1 && b.got().length === 1, 150);
  const alert = a.decrypt(a.got()[0].body);
  assert.equal(alert.title, "CSE 100 has 2 seats open");
  await until("the email", () => mails.length === 3);
  assert.deepEqual([mails[2].to, mails[2].subject], [[{ email: "c@example.com" }], "CSE 100 has 2 seats open"]);
  assert.match(mails[2].textContent, /Open the class at ASU: https:\/\/catalog.*Stop these emails: \S+stop=\w+/s);
  assert.match(alert.body, /Class 12440/);
  assert.match(alert.url, /^https:\/\/catalog\.apps\.asu\.edu\/.*keywords=12440&.*term=2271$/);
  assert.match(a.got()[0].headers.authorization, /^vapid t=.+, k=.+/);

  // Still open on the next check: no repeat.
  seen = checks;
  await until("another check", () => checks > seen);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(pushes.length, 2);
  assert.equal(mails.length, 3);

  // Totals, and a visit that is counted without an id.
  const ua = { "User-Agent": "Mozilla/5.0" };
  await fetch(`${APP}/api/visit`, { method: "POST", headers: ua, body: '{"first":true}' });
  await fetch(`${APP}/api/visit`, { method: "POST", headers: ua, body: '{"first":false}' });
  await fetch(`${APP}/api/visit`, { method: "POST", headers: { "User-Agent": "Googlebot" }, body: '{"first":true}' });
  const { data: s } = await a.call("GET", "/api/stats");
  assert.deepEqual([s.visitors, s.days.at(-1).visitors, s.students, s.watches, s.classes, s.openings, s.alerts], [1, 2, 3, 3, 1, 1, 3]);

  // An address the browser has given up is forgotten, and stopping ends the checks.
  pushStatus = [410];
  await a.call("POST", "/api/test");
  assert.equal((await a.call("GET", "/api/state")).data.alertsOn, false);
  await fetch(mails[2].headers["List-Unsubscribe"].slice(1, -1), { method: "POST" });
  assert.equal((await c.call("GET", "/api/state")).data.email, null, "unsubscribing deletes the address");
  for (const x of [a, b, c]) assert.equal((await x.call("DELETE", "/api/watches?id=2271-12440")).data.watches.length, 0);
  assert.equal((await a.call("GET", "/api/stats")).data.watchingNow, 0);
});
