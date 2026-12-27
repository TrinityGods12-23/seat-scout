const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== ""));
  return node;
}

// ---- This browser's identity: a random id, kept only here ----

const stored = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
let device = stored.get("device");
if (!device) stored.set("device", (device = crypto.randomUUID()));

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "X-Device": device, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error("Can't reach Seat Scout. Check your connection.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error ?? "Something went wrong. Try again.");
  return data;
}

function say(message) {
  $("notice").textContent = message ?? "";
  $("notice").hidden = !message;
  if (message) $("notice").scrollIntoView({ block: "nearest" });
}

/** Runs an action from a button: one at a time, with any failure shown to the person. */
async function busy(button, work) {
  button.disabled = true;
  say();
  try {
    await work();
  } catch (e) {
    say(e.message);
  } finally {
    button.disabled = false;
  }
}

// ---- Notifications ----

const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

let config = null;
let state = { watches: [], alertsOn: false };
let found = null;
let clockSkew = 0;

function keyBytes(s) {
  return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}

function sameKey(sub) {
  const have = sub.options.applicationServerKey;
  if (!have) return true;
  const want = keyBytes(config.pushKey);
  const got = new Uint8Array(have);
  return got.length === want.length && got.every((b, i) => b === want[i]);
}

/** Gives the server this browser's current push address, creating one if needed. */
async function connectPush() {
  await navigator.serviceWorker.register("/sw.js");
  const worker = await navigator.serviceWorker.ready;
  let sub = await worker.pushManager.getSubscription();
  if (sub && !sameKey(sub)) {
    await sub.unsubscribe();
    sub = null;
  }
  try {
    sub ??= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(config.pushKey) });
  } catch {
    throw new Error("This browser couldn't turn on notifications. Private windows and some browsers block them.");
  }
  await api("PUT", "/api/device", sub.toJSON());
  state.alertsOn = true;
}

/** Must be the first thing a click does: browsers only show the question right after a tap. */
async function allowPush() {
  if (!canPush) {
    showSetup();
    throw new Error(isApple ? "Add Seat Scout to your Home Screen first. Here's how." : "This browser can't receive notifications. Open this page in Chrome, Edge, Firefox or Safari.");
  }
  const answer = await Notification.requestPermission();
  if (answer !== "granted") {
    showSetup();
    throw new Error("Seat Scout can't alert you until notifications are allowed.");
  }
  await connectPush();
  showSetup();
}

function showSetup() {
  let title = "";
  let text = "";
  let steps = [];
  let button = false;
  if (isApple && !installed) {
    title = "On iPhone and iPad, add this to your Home Screen first";
    text = "Apple allows website notifications only from the Home Screen. It takes about ten seconds.";
    steps = ["Tap the Share button in Safari.", "Tap Add to Home Screen, then Add.", "Open Seat Scout from the new icon and add your classes there."];
  } else if (!canPush) {
    title = "This browser can't receive notifications";
    text = "Open this page in Chrome, Edge, Firefox or Safari. If you came from another app, use its Open in browser option.";
  } else if (Notification.permission === "denied") {
    title = "Notifications are blocked";
    text = "Open the site settings next to the address bar, or your phone's notification settings, and allow notifications for Seat Scout. Then reload this page.";
  } else if (state.watches.length && !state.alertsOn) {
    title = "Notifications are off, so you won't hear about open seats";
    button = true;
  }
  $("setup").hidden = !title;
  $("setup-title").textContent = title;
  $("setup-text").textContent = text;
  $("setup-steps").replaceChildren(...steps.map((s) => el("li", {}, s)));
  $("setup-steps").hidden = !steps.length;
  $("setup-go").hidden = !button;
}

// ---- Drawing ----

const idOf = (s) => `${s.term}-${s.nbr}`;
const termName = (value) => config?.terms.find((t) => t.value === value)?.label ?? "";

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() + clockSkew - ms) / 1000));
  if (s < 90) return `${s} seconds ago`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} minutes ago` : `${Math.round(m / 60)} hours ago`;
}

function row(s, flags, ...actions) {
  return el("li", { className: s.open ? "isopen" : "" },
    el("div", { className: "count" }, el("b", {}, s.open ? String(s.open) : "Full"), el("span", {}, s.open ? `of ${s.cap}` : `${s.cap} seats`)),
    el("div", { className: "what" },
      el("b", {}, `${s.course} ${s.title}`),
      el("p", {}, [`Class ${s.nbr}`, [s.kind, s.instructor].filter(Boolean).join(" with ")].filter(Boolean).join(", ")),
      ...[s.when, s.where, s.dates].filter(Boolean).map((line) => el("p", {}, line)),
      ...flags.filter(Boolean).map((f) => el("p", { className: "flag" }, f))),
    el("div", { className: "act" }, ...actions));
}

function reservedNote(s) {
  return s.open && s.reserved ? "Some of these seats are reserved for certain students" : "";
}

function drawFound() {
  $("results").hidden = !found;
  if (!found) return;
  const { sections, total, term, q } = found;
  const watched = new Set(state.watches.map((w) => w.id));
  $("results-title").textContent = sections.length ? `${q}, ${termName(term)}` : `Nothing found for ${q}`;
  $("results-note").textContent = !sections.length
    ? `ASU lists no such class for ${termName(term)}. Check the number and the term.`
    : total > sections.length
      ? `Showing ${sections.length} of ${total} sections. If yours is missing, search for its 5-digit class number.`
      : sections.some((s) => s.kind === "Laboratory" || s.kind === "Recitation")
        ? "If the course has a lab or recitation, watch the one you need as well as the lecture."
        : "";
  $("sections").replaceChildren(...sections.map((s) => {
    const over = s.closesAt !== null && s.closesAt < Date.now() + clockSkew;
    const on = watched.has(idOf(s));
    const label = s.cancelled ? "Cancelled" : over ? "Registration ended" : on ? "Watching" : "Watch";
    const button = el("button", { disabled: s.cancelled || over || on }, label);
    button.setAttribute("aria-label", `${label} ${s.course}, class ${s.nbr}`);
    button.addEventListener("click", () => busy(button, async () => {
      await allowPush();
      setState(await api("POST", "/api/watches", { term: s.term, nbr: s.nbr }));
    }).then(drawFound));
    return row(s, [reservedNote(s)], button);
  }));
}

function drawWatches() {
  $("empty").hidden = state.watches.length > 0;
  $("test").hidden = !state.alertsOn;
  $("watches").replaceChildren(...state.watches.map((w) => {
    const link = el("a", { href: w.link, target: "_blank", rel: "noopener" }, "Open at ASU");
    const stop = el("button", { className: "quiet" }, "Stop");
    stop.setAttribute("aria-label", `Stop watching ${w.course}, class ${w.nbr}`);
    stop.addEventListener("click", () => busy(stop, async () => {
      setState(await api("DELETE", `/api/watches?id=${encodeURIComponent(w.id)}`));
      drawFound();
    }));
    return row(w, [
      w.unlisted ? "ASU no longer lists this class. Check that it wasn't cancelled." : "",
      w.cancelled ? "ASU has cancelled this class." : "",
      reservedNote(w),
      w.open && !w.cancelled ? "Open now. You'll be alerted if it fills and opens again." : "",
    ], link, stop);
  }));
}

function drawPulse() {
  $("pulse").textContent = !state.watches.length ? "Free, no sign-up"
    : state.asuDown ? "ASU's class search is down. Still trying."
    : state.lastGoodCheck ? `Checked ASU ${ago(state.lastGoodCheck)}`
    : "Checking ASU";
}

function setState(next) {
  state = next;
  clockSkew = next.now - Date.now();
  drawWatches();
  drawPulse();
  showSetup();
}

/** A lecture hall seen from the back, with one free seat. */
function drawSeats() {
  const hair = ["#2b1b17", "#5b3420", "#15121f", "#8a5a2b", "#d9a441", "#3a2420", "#b5482a"];
  const skin = ["#8d5a3b", "#c98f66", "#e9b993", "#6b4028", "#f2cfae"];
  const shirt = ["#ff5a36", "#ffb02e", "#ff8fc0", "#17a398", "#ffffff", "#6b3fe0", "#2f6bff"];
  const pick = (list, r, i) => list[(i * 5 + r * 3 + ((i * i) % 7)) % list.length];
  let out = "";
  [[70, 92, "#5a55c9"], [160, 118, "#463fb0"], [282, 150, "#342c91"]].forEach(([y, w, chair], r) => {
    for (let i = 0; i * w < 760 + w; i++) {
      const cx = i * w - (r % 2 ? w / 2 : 0) + w / 2;
      const free = r === 1 && i === 4;
      if (!free) {
        const x = cx + (((i * 3 + r) % 3) - 1) * w * 0.05;
        const long = (i + r) % 3 === 0;
        out += `<rect x="${x - w * 0.33}" y="${y}" width="${w * 0.66}" height="${w * 0.6}" rx="${w * 0.2}" fill="${pick(shirt, r, i)}"/>
          <rect x="${x - w * 0.08}" y="${y - w * 0.12}" width="${w * 0.16}" height="${w * 0.2}" fill="${pick(skin, r, i)}"/>
          <circle cx="${x - w * 0.2}" cy="${y - w * 0.2}" r="${w * 0.05}" fill="${pick(skin, r, i)}"/><circle cx="${x + w * 0.2}" cy="${y - w * 0.2}" r="${w * 0.05}" fill="${pick(skin, r, i)}"/>
          <rect x="${x - w * 0.2}" y="${y - w * 0.43}" width="${w * 0.4}" height="${w * (long ? 0.58 : 0.38)}" rx="${w * 0.19}" fill="${pick(hair, r, i)}"/>`;
      }
      out += `<rect x="${cx - w * 0.44}" y="${y + w * (free ? 0.02 : 0.2)}" width="${w * 0.88}" height="${w * 1.2}" rx="${w * 0.16}" fill="${free ? "#c8f53c" : chair}"/>`;
    }
  });
  $("seats").setAttribute("viewBox", "0 20 760 330");
  $("seats").innerHTML = out;
}

// ---- Starting up ----

$("find").addEventListener("submit", (e) => {
  e.preventDefault();
  busy($("go"), async () => {
    if (!config) await loadConfig();
    const term = $("term").value;
    const q = $("q").value.trim().toUpperCase();
    stored.set("term", term);
    found = { ...(await api("GET", `/api/search?${new URLSearchParams({ term, q })}`)), term, q };
    drawFound();
    $("results").scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  });
});
$("results-close").addEventListener("click", () => { found = null; drawFound(); });
$("setup-go").addEventListener("click", () => busy($("setup-go"), async () => { await allowPush(); await refresh(); }));
$("test").addEventListener("click", () => busy($("test"), async () => {
  await api("POST", "/api/test");
  $("test").textContent = "Test alert sent";
  setTimeout(() => ($("test").textContent = "Send a test alert"), 5000);
}));

async function refresh() {
  setState(await api("GET", "/api/state"));
}

async function loadConfig() {
  config = await api("GET", "/api/config");
  const last = stored.get("term");
  $("term").replaceChildren(...config.terms.map((t) => el("option", { value: t.value, selected: t.value === last }, t.label)));
}

/** Counts this visit once a day. The dates stay in this browser; the server only adds one. */
function countVisit() {
  const today = new Date().toLocaleDateString("en-CA");
  const last = stored.get("visited");
  if (last === today || navigator.webdriver) return;
  stored.set("visited", today);
  if (stored.get("visited") !== today) return; // Storage is blocked, so every load would count again.
  api("POST", "/api/visit", { first: last === null }).catch(() => {});
}

drawSeats();
countVisit();
drawPulse();
showSetup();
try {
  await loadConfig();
  // Push addresses can change without notice, so confirm this one on every visit.
  if (canPush && Notification.permission === "granted") await connectPush().catch(() => {});
  await refresh();
} catch (e) {
  say(e.message);
}
setInterval(() => { if (!document.hidden && state.watches.length) refresh().catch(() => {}); }, 30_000);
setInterval(drawPulse, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh().catch(() => {}); });
