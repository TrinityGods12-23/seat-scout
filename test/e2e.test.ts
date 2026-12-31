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
let mixed: { taken: number; groups: [number, number][] } = { taken: 40, groups: [[20, 20]] };
let asuFails = false;
let checks = 0;
let turnAway: { status: number; wait?: number } | null = null;
let asked = 0;
let together = 0;
let mostTogether = 0;
let pushStatus: number[] = [];
let outOfCredit = false;
const mails: any[] = [];
const welcomed = new Set<string>();
const pushes: { path: string; body: Buffer; headers: any }[] = [];

const mock = createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  if (url.pathname.startsWith("/push/")) {
    const parts: Buffer[] = [];
    req.on("data", (p) => parts.push(p)).on("end", () => {
      if (url.pathname.includes("made-up")) return void res.writeHead(410).end();
      // The first one to each address only checks that the address works.
      if (!welcomed.has(url.pathname)) return void (welcomed.add(url.pathname), res.writeHead(201).end());
      const status = pushStatus.shift() ?? 201;
      if (status === 201) pushes.push({ path: url.pathname, body: Buffer.concat(parts), headers: req.headers });
      res.writeHead(status).end();
    });
    return;
  }
  if (url.pathname === "/mail") {
    let text = "";
    req.on("data", (p) => (text += p)).on("end", () => {
      if (outOfCredit) return void res.writeHead(402).end('{"code":"not_enough_credits"}');
      mails.push(JSON.parse(text)); res.writeHead(201).end("{}");
    });
    return;
  }
  asked++;
  mostTogether = Math.max(mostTogether, ++together);
  res.on("close", () => together--);
  if (turnAway) return void res.writeHead(turnAway.status, turnAway.wait ? { "Retry-After": String(turnAway.wait) } : {}).end();
  if (asuFails) return void res.writeHead(500).end();
  if (url.pathname === "/terms") {
    return void res.end(JSON.stringify({ currentTerm: [{ value: "2271" }], fullList: [{ value: "2274", label: "Summer 2027" }, { value: "2271", label: "Spring 2027" }, { value: "2267", label: "Fall 2026" }] }));
  }
  const nbr = url.searchParams.get("keywords") ?? "12440";
  if (url.searchParams.get("term") === "2274") {
    return void res.end(JSON.stringify({ classes: [asuRow({ nbr, term: "2274" })], total: { value: 1 } }));
  }
  if (nbr === "22222") {
    return void res.end(JSON.stringify({ classes: [asuRow({ nbr, cap: 40, reserved: "Y", ...mixed })], total: { value: 1 } }));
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
    "--persist-to", mkdtempSync(join(tmpdir(), "seat-")), "--var", `ASU_API:${mockOrigin}`, "--var", `DEV_PUSH_ORIGIN:${mockOrigin}`, "--var", "DEV_SPEED:6", "--var", "DEV_MAX_CLASSES:20",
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
  assert.equal((await c.call("POST", `/api/email/confirm?token=${token}`)).status, 200);
  assert.equal((await c.call("POST", "/api/test/email")).status, 404, "there is no test email");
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
  await until("the email", () => mails.length === 2);
  assert.deepEqual([mails[1].to, mails[1].subject], [[{ email: "c@example.com" }], "SEAT ALERT: CSE 100 has 2 seats OPEN!"]);
  assert.match(mails[1].textContent, /Open the class at ASU: https:\/\/catalog.*Stop these emails: \S+stop=\w+/s);
  assert.match(alert.body, /Class 12440/);
  assert.match(alert.url, /^https:\/\/catalog\.apps\.asu\.edu\/.*keywords=12440&.*term=2271$/);
  assert.match(a.got()[0].headers.authorization, /^vapid t=.+, k=.+/);

  // Still open on the next check: no repeat.
  seen = checks;
  await until("another check", () => checks > seen);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(pushes.length, 2);
  assert.equal(mails.length, 2);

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
  await fetch(mails[1].headers["List-Unsubscribe"].slice(1, -1), { method: "POST" });
  assert.equal((await c.call("GET", "/api/state")).data.email, null, "unsubscribing deletes the address");
  for (const x of [a, b, c]) assert.equal((await x.call("DELETE", "/api/watches?id=2271-12440")).data.watches.length, 0);
  assert.equal((await a.call("GET", "/api/stats")).data.watchingNow, 0);
});

test("people hear only about the seats they asked for, in up to 6 classes", async () => {
  const cls = { term: "2271", nbr: "22222" };
  const people = { any: browser(), general: browser(), reserved: browser() };
  for (const [want, x] of Object.entries(people)) {
    await x.call("PUT", "/api/device", x.sub());
    const { data } = await x.call("POST", "/api/watches", want === "general" ? cls : { ...cls, want });
    assert.deepEqual([data.limit, data.watches[0].want], [6, want === "general" ? "any" : want]);
  }
  assert.equal((await people.general.call("PATCH", "/api/watches", { id: "2271-22222", want: "general" })).data.watches[0].want, "general");
  assert.equal((await people.general.call("PATCH", "/api/watches", { id: "2271-22222", want: "x" })).status, 400);
  const last = (x: ReturnType<typeof browser>) => x.decrypt(x.got().at(-1)!.body);

  mixed = { taken: 38, groups: [[20, 18]] };
  await until("reserved seats", () => people.any.got().length === 1 && people.reserved.got().length === 1);
  assert.equal(last(people.any).title, "CSE 100 has 2 seats open");
  assert.match(last(people.any).body, /All of them are reserved/);
  assert.equal(last(people.reserved).title, "CSE 100 has 2 reserved seats open");

  mixed = { taken: 37, groups: [[20, 18]] };
  await until("an unreserved seat", () => people.any.got().length === 2 && people.general.got().length === 1);
  assert.equal(last(people.general).title, "CSE 100 has 1 unreserved seat open");
  assert.doesNotMatch(last(people.general).body, /eserved/);
  assert.match(last(people.any).body, /2 of them are reserved/);
  await new Promise((r) => setTimeout(r, 6000));
  assert.deepEqual(Object.values(people).map((x) => x.got().length), [2, 1, 1], "no repeats");

  for (let i = 1; i < 6; i++) assert.equal((await people.any.call("POST", "/api/watches", { term: "2271", nbr: `3000${i}` })).status, 200);
  const over = await people.any.call("POST", "/api/watches", { term: "2271", nbr: "30006" });
  assert.deepEqual([over.status, over.data.error], [409, "You can watch 6 classes at a time. Remove one first."]);
});

test("ASU is asked as little as possible, and left alone when it says so", async () => {
  const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const x = browser();
  await x.call("PUT", "/api/device", x.sub());
  for (const w of (await x.call("GET", "/api/state")).data.watches) await x.call("DELETE", `/api/watches?id=${w.id}`);

  // Many people at once: one request per semester for the search, and none to add what it showed.
  taken = 125;
  const crowd = Array.from({ length: 6 }, browser);
  await Promise.all(crowd.map((p) => p.call("PUT", "/api/device", p.sub())));
  let before = checks;
  await Promise.all(crowd.map((p) => p.call("GET", "/api/search?q=12440")));
  assert.ok(checks - before <= 1, "a shared search");
  const adds = await Promise.all(crowd.map((p) => p.call("POST", "/api/watches", { term: "2271", nbr: "12440" })));
  assert.deepEqual(adds.map((r) => r.data.watches.length), [1, 1, 1, 1, 1, 1]);
  assert.ok(checks - before <= 1, "adding reuses the search");

  // Six watchers, one check per cycle. A cycle takes 10 seconds at this speed.
  await until("the first check", () => checks > before);
  before = checks;
  await nap(21_000);
  assert.ok(checks - before >= 1 && checks - before <= 3, `${checks - before} checks in two cycles`);
  assert.ok(mostTogether <= 5, `${mostTogether} requests at once`);

  const paused = async () => (await crowd[0].call("GET", "/api/state")).data;
  for (const [status, wait] of [[429, 20], [403, undefined]] as const) {
    turnAway = { status, wait };
    await until(`the pause after ${status}`, async () => (await paused()).paused);
    await nap(300); // Requests that were already on their way.
    taken = status === 429 ? 124 : 125;
    before = asked;
    const { status: code, data } = await crowd[1].call("GET", "/api/search?q=54321");
    assert.deepEqual([code, /slow down/.test(data.error), /isn't accepting/.test(data.error)], [502, status === 429, status === 403]);
    await nap(12_000);
    assert.equal(asked, before, `nothing is asked after ${status}`);
    const held = await paused();
    assert.equal(held.watches[0].open, status === 429 ? 0 : 1, "the last good count stays");
    assert.equal(held.asuDown, true);
    turnAway = null;
    await until("checks to resume", async () => !(await paused()).asuDown, 90);
    // The seat that opened during the first pause is still noticed, once per person.
    if (status === 429) await until("the late alerts", () => crowd.every((p) => p.got().length === 1));
  }
  await until("the class to look full again", async () => (await paused()).watches[0].open === 0);
  taken = 124;
  await until("a second alert after it filled and reopened", () => crowd.every((p) => p.got().length === 2));
});

test("a made-up address is refused, and an address has one list however it is spelled", async () => {
  const [fake, x, again] = [browser(), browser(), browser()];
  const cls = { term: "2271", nbr: "33333" };
  assert.equal((await fake.call("PUT", "/api/device", { ...fake.sub(), endpoint: `${mockOrigin}/push/made-up` })).status, 502);
  assert.equal((await fake.call("GET", "/api/state")).data.alertsOn, false);
  assert.equal((await fake.call("POST", "/api/watches", cls)).status, 409);

  await x.call("PUT", "/api/device", x.sub());
  assert.equal((await x.call("POST", "/api/watches", cls)).data.watches.length, 1);
  assert.equal((await x.call("POST", "/api/device/moved", { from: x.sub().endpoint, to: { ...x.sub(), endpoint: `${mockOrigin}/push/made-up` } })).status, 502);
  assert.equal((await x.call("GET", "/api/state")).data.alertsOn, true, "a bad new address doesn't replace a good one");

  const before = welcomed.size;
  assert.equal((await again.call("PUT", "/api/device", { ...x.sub(), endpoint: `${x.sub().endpoint}?again=1` })).status, 200);
  assert.equal(welcomed.size, before, "no second welcome");
  assert.equal((await again.call("GET", "/api/state")).data.watches.length, 1, "the list follows the address");
  const old = (await x.call("GET", "/api/state")).data;
  assert.deepEqual([old.alertsOn, old.watches.length], [false, 0]);
  assert.equal((await again.call("DELETE", "/api/watches?id=2271-33333")).status, 200);

  for (let i = 1; i <= 5; i++) {
    const { status, data } = await again.call("POST", "/api/test");
    assert.deepEqual([status, Boolean(data.over)], [200, i === 5], `test notification ${i}`);
  }
  const sixth = await again.call("POST", "/api/test");
  assert.equal(sixth.status, 429);
  assert.match(sixth.data.error, /limit of 5 test notifications a day/);
  assert.equal(x.got().length, 5);
});

test("people are told when the site is full, and when the day's emails run out", async () => {
  // The site allows 40 changes a minute from one address, and every browser here shares one.
  const patient = async (x: ReturnType<typeof browser>, method: string, path: string, body?: unknown) => {
    for (;;) {
      const r = await x.call(method, path, body);
      if (r.status !== 429) return r;
      await new Promise((go) => setTimeout(go, 5000));
    }
  };
  const crowd = Array.from({ length: 4 }, browser);
  for (const x of crowd) assert.equal((await patient(x, "PUT", "/api/device", x.sub())).status, 200);
  const newcomer = crowd[3];
  const add = (x: ReturnType<typeof browser>, nbr: number) => patient(x, "POST", "/api/watches", { term: "2271", nbr: String(nbr) });
  const watching = async () => (await newcomer.call("GET", "/api/stats")).data.watchingNow as number;
  const start = await watching();
  for (let i = 0; i < 20 - start; i++) assert.equal((await add(crowd[Math.floor(i / 6)], 40000 + i)).status, 200);
  assert.equal(await watching(), 20);
  const over = await add(newcomer, 49999);
  assert.equal(over.status, 503);
  assert.match(over.data.error, /already watching 20 classes.*developer is working on expanding/);
  const shared = await add(newcomer, 40000);
  assert.deepEqual([shared.status, shared.data.full], [200, 20], "a class that is already watched still fits");
  assert.equal((await crowd[0].call("DELETE", "/api/watches?id=2271-40001")).data.full, null);
  assert.equal((await add(newcomer, 49999)).status, 200, "a freed spot can be used");

  const sent = mails.length;
  assert.equal((await patient(newcomer, "PUT", "/api/email", { address: "d@example.com" })).status, 200);
  const token = /confirm=(\w+)/.exec(mails[sent].textContent)![1];
  assert.equal((await patient(newcomer, "POST", `/api/email/confirm?token=${token}`)).status, 200);
  assert.equal((await newcomer.call("GET", "/api/state")).data.emailsOut, false);
  const alerts = (await newcomer.call("GET", "/api/stats")).data.alerts;
  outOfCredit = true;
  const late = await patient(crowd[1], "PUT", "/api/email", { address: "e@example.com" });
  assert.equal(late.status, 503);
  assert.match(late.data.error, /sent all the emails it can for today. Try again tomorrow/);
  assert.equal(late.data.email, undefined);
  assert.equal((await newcomer.call("GET", "/api/state")).data.emailsOut, true);
  await until("the notice", () => newcomer.got().length === 1);
  assert.equal(newcomer.decrypt(newcomer.got()[0].body).title, "Email alerts are paused for today");
  assert.equal((await patient(crowd[1], "PUT", "/api/email", { address: "e@example.com" })).status, 503);
  await new Promise((r) => setTimeout(r, 6000));
  assert.equal(newcomer.got().length, 1, "told once a day");
  assert.equal(crowd[1].got().length, 0, "only people who use email are told");
  assert.equal((await newcomer.call("GET", "/api/stats")).data.alerts, alerts, "a notice isn't a seat alert");
});
