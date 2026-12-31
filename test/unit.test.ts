import test from "node:test";
import assert from "node:assert/strict";
import { AsuError, asuLink, endOfDay, newlyOpen, parseQuery, pauseFor, readRetryAfter, toSection, troubleOf, WANTS } from "../src/asu.ts";
import { addressKey, b64url, createVapidKeys, encrypt, unb64url, validSubscription, vapidHeader } from "../src/push.ts";
import { cleanEmail } from "../src/mail.ts";
import { asuRow } from "./fixtures.ts";

test("reads course names and class numbers the way students type them", () => {
  assert.deepEqual(parseQuery(" 12440 "), { nbr: "12440" });
  for (const q of ["CSE 110", "cse110", "Cse-110"]) assert.deepEqual(parseQuery(q), { subject: "CSE", number: "110" });
  for (const q of ["", "1244", "calculus", "CSE", "12440&x=1"]) assert.equal(parseQuery(q), null);
});

test("turns an ASU row into a section", () => {
  const s = toSection(asuRow())!;
  assert.equal(s.open, 54);
  assert.equal(s.when, "T Th 3:00 PM to 4:15 PM");
  assert.equal(s.where, "Tempe - PSH152");
  assert.equal(s.instructor, "Soumya Indela");
  const hybrid: any = asuRow();
  hybrid.DAYLIST = ["Th", "&nbsp;"];
  assert.equal(toSection(hybrid)!.when, "Th 3:00 PM to 4:15 PM");
});

test("never guesses a seat count", () => {
  const row: any = asuRow();
  delete row.seatInfo;
  assert.equal(toSection(row), null);
  assert.equal(toSection(asuRow({ cap: 30, taken: 34 }))!.open, 0);
  assert.equal(toSection(asuRow({ status: "X" }))!.open, 0);
});

test("counts reserved seats the way ASU lists them", () => {
  const held = (cap: number, taken: number, groups: [number, number][], reserved = "Y") => toSection(asuRow({ cap, taken, reserved, groups }))!.held;
  assert.equal(held(72, 32, [[30, 9], [10, 2]]), 29);
  assert.equal(held(450, 414, [[1, 23], [50, 50], [1, 100]]), 0, "closed groups stay listed with a size of 1");
  assert.equal(held(40, 40, [[40, 36]]), 0, "a full class has nothing to offer");
  assert.equal(held(40, 18, [[40, 15]]), 22, "never more than the open seats");
  assert.equal(held(30, 10, [[1, 0]], "N"), 0);
});

test("each choice hears only about its own seats", () => {
  const s = (open: number, held: number, reserved = "Y") => toSection(asuRow({ cap: 40, taken: 40 - open, reserved, groups: [[held, 0]] }))!;
  const hears = (a: ReturnType<typeof s>, b: ReturnType<typeof s>) => WANTS.filter((w) => newlyOpen(a, b, w));
  assert.deepEqual(hears(s(0, 0), s(2, 2)), ["any", "reserved"]);
  assert.deepEqual(hears(s(0, 0), s(2, 0)), ["any", "general"]);
  assert.deepEqual(hears(s(2, 2), s(3, 2)), ["any", "general"], "an unreserved seat beside reserved ones");
  assert.deepEqual(hears(s(2, 2), s(4, 4)), []);
  assert.deepEqual(hears(s(5, 0, "N"), s(5, 2)), [], "seats set aside later are not an opening");
  assert.deepEqual(hears(s(0, 0, "N"), s(1, 0, "N")), ["any", "general", "reserved"], "no reserved seats, so every seat counts");
  assert.deepEqual(hears(s(3, 0, "N"), s(4, 0, "N")), []);
});

test("a deadline lasts until midnight in Arizona", () => {
  assert.equal(endOfDay("2027-01-31 00:00:00.0"), Date.parse("2027-02-01T00:00:00-07:00"));
  assert.equal(endOfDay(""), null);
});

test("encryption reproduces the example in RFC 8291", async () => {
  const pub = unb64url("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
  const jwk = { kty: "EC", crv: "P-256", x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)) };
  const ec = { name: "ECDH", namedCurve: "P-256" };
  const pair = {
    publicKey: await crypto.subtle.importKey("jwk", jwk, ec, true, []),
    privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" }, ec, true, ["deriveBits"]),
  } as CryptoKeyPair;
  const out = await encrypt(
    "When I grow up, I want to be a watermelon",
    { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
    { salt: unb64url("DGv6ra1nlYgDCS1FRnbzlw"), pair },
  );
  assert.equal(b64url(out),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("the server signature verifies against its public key", async () => {
  const keys = await createVapidKeys();
  const header = await vapidHeader("https://fcm.googleapis.com/fcm/send/abc", "https://example.com", keys);
  const [, jwt, k] = /^vapid t=(.+), k=(.+)$/.exec(header)!;
  const [h, c, sig] = jwt.split(".");
  const key = await crypto.subtle.importKey("raw", unb64url(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, unb64url(sig), new TextEncoder().encode(`${h}.${c}`)));
  assert.equal(JSON.parse(atob(c)).aud, "https://fcm.googleapis.com");
});

test("only real push services are accepted", async () => {
  const keys = { p256dh: (await createVapidKeys()).publicKey, auth: b64url(new Uint8Array(16)) };
  const ok = (endpoint: string) => validSubscription({ endpoint, keys });
  assert.ok(ok("https://fcm.googleapis.com/fcm/send/x"));
  assert.ok(ok("https://web.push.apple.com/x"));
  assert.ok(!ok("https://evil.com/fcm.googleapis.com"));
  assert.ok(!ok("https://fcm.googleapis.com.evil.com/x"));
  assert.ok(!ok("http://fcm.googleapis.com/x"));
  assert.ok(!ok("http://127.0.0.1/x"));
});

test("one push address can't pass as several", () => {
  const same = (a: string, b: string) => addressKey(a) === addressKey(b);
  const fcm = "https://fcm.googleapis.com/fcm/send/ab:c-D_1";
  for (const other of ["https://fcm.googleapis.com/wp/ab:c-D_1", `${fcm}?x=1`, `${fcm}#x`, fcm.replace("D", "%44"), `${fcm}==`]) assert.ok(same(fcm, other), other);
  assert.ok(same("https://a.notify.windows.com/w/?token=Bq%2bz%3d", "https://b.notify.windows.com/w/?x=1&token=Bq%2Bz"));
  assert.ok(!same(fcm, fcm.replace("D", "d")));
  assert.ok(!same("https://a.notify.windows.com/w/?token=Bqa", "https://a.notify.windows.com/w/?token=Bqb"));
});

test("the ASU link leaves out the setting that blanks ASU's page", () => {
  const url = new URL(asuLink("2271", "34639"));
  assert.equal(url.searchParams.get("keywords"), "34639");
  assert.equal(url.searchParams.get("term"), "2271");
  assert.equal(url.searchParams.has("refine"), false);
});

test("email addresses are checked before anything is sent", () => {
  assert.equal(cleanEmail(" Sparky@ASU.edu "), "sparky@asu.edu");
  for (const bad of ["", "sparky", "a@b", "a b@asu.edu", "a@asu.edu,b@asu.edu", "a@asu.edu\nBcc: x@y.com", 5]) assert.equal(cleanEmail(bad), null);
});

test("ASU's answers are told apart", () => {
  assert.equal(troubleOf(429, 0), "limited");
  assert.equal(troubleOf(503, 5000), "limited", "it said when to come back");
  for (const status of [401, 403, 302]) assert.equal(troubleOf(status, 0), "refused");
  for (const status of [500, 503, 404]) assert.equal(troubleOf(status, 0), "failed");

  const now = Date.parse("2027-01-10T12:00:00Z");
  assert.equal(readRetryAfter("120", now), 120_000);
  assert.equal(readRetryAfter("Sun, 10 Jan 2027 12:02:00 GMT", now), 120_000);
  for (const v of [null, "", "soon", "Sun, 10 Jan 2027 11:00:00 GMT"]) assert.equal(readRetryAfter(v, now), 0);
});

test("pauses grow, and are never shorter than ASU asked for", () => {
  const minutes = (trouble: "limited" | "refused", before: number, retryAfter = 0, random = 0) =>
    pauseFor(new AsuError("", trouble, retryAfter), before, 1, random) / 60_000;
  assert.deepEqual([0, 1, 2, 9].map((n) => minutes("limited", n)), [1, 2, 4, 60]);
  assert.deepEqual([0, 1, 2, 20].map((n) => minutes("refused", n)), [5, 10, 20, 1440]);
  assert.equal(minutes("limited", 0, 3 * 3_600_000), 180);
  assert.ok(minutes("limited", 0, 600_000, 0.5) > 10, "the random part only adds");
});
