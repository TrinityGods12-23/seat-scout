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

/** Gives up on a step that may never finish. The error is marked `late`. */
function within(ms, step, message) {
  let timer;
  const late = new Promise((_, fail) => { timer = setTimeout(() => fail(Object.assign(new Error(message), { late: true })), ms); });
  return Promise.race([step, late]).finally(() => clearTimeout(timer));
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "X-Device": device, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    if (e.name === "TimeoutError") throw new Error("Seat Scout took too long to answer. Try again.");
    throw new Error("Can't reach Seat Scout. Check your connection.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error ?? "Something went wrong. Try again.");
  return data;
}

/** The line beside the Watch button. */
function say(text = "", bad = false) {
  $("message").textContent = text;
  $("message").classList.toggle("bad", bad);
}

/** The line under the class field. */
function fieldError(text = "") {
  $("q-error").textContent = text;
  $("q-error").hidden = !text;
  $("q-hint").hidden = Boolean(text);
  $("q").setAttribute("aria-invalid", String(Boolean(text)));
  if (text) $("q").focus();
}

/** Runs an action from a button: one at a time, with any failure shown to the person. */
async function busy(button, label, work, fail = (m) => say(m, true)) {
  if (button.getAttribute("aria-disabled") === "true") return;
  const before = button.textContent;
  const at = document.activeElement;
  // Not `disabled`, which would make keyboard users lose their place.
  button.setAttribute("aria-disabled", "true");
  button.textContent = label;
  say();
  fieldError();
  try {
    await work();
  } catch (e) {
    fail(e.message);
  } finally {
    button.removeAttribute("aria-disabled");
    if (button.textContent === label) button.textContent = before;
    // If the focused control has gone, its button is the nearest place left, or else the test button that replaced it.
    if (document.activeElement === document.body && at !== document.body) {
      for (const next of [at, button, $("test")]) {
        next.focus();
        if (document.activeElement === next) break;
      }
    }
  }
}

// ---- Notifications ----

const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
// An app installed from Samsung Internet never shows the notification question, and the request never finishes.
const samsung = /SamsungBrowser/.test(navigator.userAgent);
const samsungApp = installed && samsung;
const samsungHelp = "If you installed Seat Scout from Samsung Internet before, remove that app first, because it stops alerts here too. Then tap the three dots in the bottom right-hand corner, Settings, and allow this site under Notifications, which may be inside Sites and downloads. Then come back here.";
const canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

let config = null;
let state = { watches: [], alertsOn: false, email: null };
let loaded = false;
let found = null;
const picked = new Set();
const wants = new Map(); // Which seats to hear about, for sections picked but not added yet.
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
let connecting = null;
const connectPush = () => connecting ??= within(20_000, subscribe(), "Turning on notifications took too long. Try again in a minute.")
  .finally(() => { connecting = null; });

async function subscribe() {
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

let asking = null;
let unanswered = false;
let dismissed = false; // The question closed without a yes or no, or the browser never drew it.

/** Asks once, and waits only so long: some phones never show the question. A late answer still counts. */
function askPermission() {
  if (Notification.permission !== "default") return Notification.permission;
  asking ??= Notification.requestPermission().then((answer) => {
    if (unanswered && answer === "granted") connectPush().then(refresh).catch(() => {});
    unanswered = false;
    dismissed = answer === "default";
    drawAlerts();
    return answer;
  }).finally(() => { asking = null; });
  return within(samsungApp || unanswered ? 3_000 : 10_000, asking, samsungApp
    ? "This app can't turn on notifications. See Notifications above for what to do."
    : "Notifications are still off. If your device is asking about them, tap Allow, then try again.").catch((e) => {
    if (e.late) unanswered = true;
    drawAlerts();
    throw e;
  });
}

/** Must be the first thing a click does: browsers only show the question right after a tap. */
async function allowPush() {
  if (!canPush) {
    drawAlerts();
    throw new Error(isApple ? "Add Seat Scout to your Home Screen first. The steps are under Install Seat Scout as a web app on your phone." : "This browser can't receive notifications. Open this page in Chrome, Edge, Firefox or Safari.");
  }
  const answer = await askPermission();
  if (answer !== "granted") {
    drawAlerts();
    throw new Error("Seat Scout can't alert you until notifications are allowed. See Notifications above.");
  }
  await connectPush();
  drawAlerts();
}

/** Where to look when a notification reached the browser but the device kept it quiet. */
const hiddenBy = /Windows/.test(navigator.userAgent)
  ? "Windows is hiding it. Open Windows Settings, System, Notifications: turn notifications on, turn on your browser in the list, and turn off Do not disturb."
  : /Mac/.test(navigator.userAgent) && !isApple
    ? "your Mac is hiding it. Open System Settings, Notifications, allow your browser there, and turn off Focus."
    : "check your device's notification settings for this browser, and turn off Do Not Disturb.";

/** True once the service worker reports that a test alert got here, or false after a while. */
function testArrives() {
  return new Promise((done) => {
    const { serviceWorker } = navigator;
    const finish = (ok) => { clearTimeout(timer); serviceWorker.removeEventListener("message", heard); done(ok); };
    const heard = (e) => { if (e.data === "test arrived") finish(true); };
    const timer = setTimeout(finish, 15_000, false);
    serviceWorker.addEventListener("message", heard);
    serviceWorker.startMessages();
  });
}

/** The Notifications row of the form: what will happen, or what the person has to fix first. */
function drawAlerts() {
  let text;
  const install = isApple && !installed;
  let warn = true;
  let turnOn = false;
  const byEmail = state.email?.confirmed && !state.emailsOut;
  if (install) {
    text = "On iPhone and iPad, notifications work only after you install Seat Scout on your Home Screen.";
  } else if (!canPush) {
    text = "This browser can't receive notifications. Open this page in Chrome, Edge, Firefox or Safari. If you came from another app, use its option to open the page in your browser.";
  } else if (Notification.permission === "denied") {
    text = installed
      ? "Notifications are blocked. Allow them in your phone's settings, under Apps, Seat Scout, Notifications. If they're on there, allow them for this site in your browser too. Then come back here."
      : samsung ? `Notifications are blocked. ${samsungHelp}`
      : "Notifications are blocked. Allow them for Seat Scout in the site settings next to the address bar, or in your phone's notification settings. Then reload this page.";
  } else if (dismissed && !state.alertsOn) {
    text = `Your browser hasn't allowed notifications yet. Tap the button to be asked again. ${samsung ? `Don't see a question? ${samsungHelp}` : ""}`;
    turnOn = true;
  } else if (state.alertsOn) {
    text = "On for this device.";
    warn = false;
  } else if (samsungApp && Notification.permission === "default") {
    text = "This installed app can't turn on notifications. Remove it, open myseatscout.pages.dev in Chrome, and install it from there.";
  } else if (unanswered) {
    text = `Off for this device. If it's asking about notifications, tap Allow. ${installed
      ? "If you don't see a question, open myseatscout.pages.dev in the browser you installed this app from, turn on notifications there, and come back here."
      : "If you don't see a question, check your browser's notification settings."}`;
    turnOn = true;
  } else if (state.watches.length) {
    text = "Off for this device, so you won't hear about open seats.";
    turnOn = true;
  } else {
    text = "Get an alert on this device when a seat opens. No email or account needed.";
    turnOn = loaded;
    warn = false;
  }
  if (warn && byEmail) {
    text = `Off for this device. Alerts go to your email instead.${install ? " To get notifications here too, install Seat Scout." : ""}`;
    warn = false;
  } else if (warn && config?.email && !state.emailsOut) {
    text += " You can also use email instead.";
  }
  $("alerts").classList.toggle("warn", warn);
  $("alerts-text").textContent = text;
  $("alerts-install").hidden = !install;
  $("alerts-on").hidden = !turnOn;
  $("test").hidden = !state.alertsOn;
  drawEmail();
}

function drawEmail() {
  const { email } = state;
  for (const id of ["email-row", "stored-email", "faq-email", "faq-email-use"]) $(id).hidden = !config?.email;
  $("email").hidden = $("email-hint").hidden = Boolean(email);
  $("email-text").hidden = !email;
  $("email-text").textContent = !email ? ""
    : email.confirmed ? `${state.emailsOut ? "Your email is" : "Alerts go to"} ${email.address}.`
    : `Check ${email.address} for a link to confirm it, including the spam folder. No alerts go there until you do.`;
  $("email-go").textContent = email ? "Remove email" : "Add email";
  $("emails-out").hidden = !state.emailsOut;
  $("emails-out").textContent = !email
    ? "Seat Scout has sent all the emails it can for today. You can add yours tomorrow. Notifications still work."
    : `Seat Scout has sent all the emails it can for today, so nothing goes to your email until tomorrow. ${state.alertsOn ? "You'll still get notifications on this device." : "Turn on notifications so you don't miss a seat."}`;
}

function emailError(text = "") {
  $("email-error").textContent = text;
  $("email-error").hidden = !text;
  $("email").setAttribute("aria-invalid", String(Boolean(text)));
}

// ---- Installing: Android browsers can offer it as one button ----

if (samsung && !installed) {
  // Samsung Internet's own installed apps can't send alerts, so hand over to Chrome. Without Chrome, this opens its store page.
  const store = encodeURIComponent("https://play.google.com/store/apps/details?id=com.android.chrome");
  $("to-chrome-go").href = `intent://${location.host}/?install#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${store};end`;
  $("to-chrome-go").onclick = () => {
    $("to-chrome-hint").textContent = `If Chrome didn't open, open it yourself and go to ${location.host}.`;
  };
  $("to-chrome").hidden = false;
} else if (/Android/.test(navigator.userAgent)) {
  let offer = null;
  addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    offer = e;
    $("install-now").hidden = false;
  });
  // Chrome makes its offer late, or not at all if the app is already there, so the button doesn't wait for it.
  if (/Chrome\//.test(navigator.userAgent)) $("install-now").hidden = false;
  $("install-go").onclick = async () => {
    // Asking before installing matters: some installed apps can't ask by themselves.
    await Promise.resolve(canPush && allowPush()).catch(() => {});
    if (!offer) {
      $("install-hint").textContent = "Your browser isn't offering to install it right now. Check whether Seat Scout is already in your apps. If it isn't, follow these steps:";
      return;
    }
    try {
      await offer.prompt();
      offer = null; // The browser lets each offer be used once.
    } catch {
      $("install-go").textContent = "Tap again to install"; // The answer took so long that the first tap no longer counts.
    }
  };
  addEventListener("appinstalled", () => ($("install-now").hidden = true));
}
// The installed app hides the install section, so links to it would go nowhere.
if (installed) for (const link of document.querySelectorAll('#faq a[href="#install"]')) link.replaceWith(link.textContent);
// The button in Samsung Internet opens this address in Chrome.
if (new URLSearchParams(location.search).has("install")) {
  history.replaceState(null, "", "/#install");
  $("install").scrollIntoView();
}

// ---- Drawing ----

const idOf = (s) => `${s.term}-${s.nbr}`;
const termName = (value) => config?.terms.find((t) => t.value === value)?.label ?? "";
const semesters = () => new Intl.ListFormat("en").format(config.terms.map((t) => t.label));
const now = () => Date.now() + clockSkew;

function ago(ms) {
  const s = Math.max(0, Math.round((now() - ms) / 1000));
  if (s < 90) return `${s} sec ago`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min ago` : `${Math.round(m / 60)} hr ago`;
}

const small = (text) => (text ? el("small", {}, text) : "");
const flag = (text) => (text ? el("span", { className: "flag" }, text) : "");
const status = (kind, text) => el("span", { className: `status ${kind}` }, text);

/** ASU's own class search page for one section. */
function asuPage(s) {
  const link = el("a", { href: s.link, target: "_blank", rel: "noopener" }, "View at ASU");
  link.setAttribute("aria-label", `View at ASU: ${s.course}, class ${s.nbr}`);
  return link;
}

function seats(s) {
  if (s.cancelled) return status("full", "Cancelled");
  return s.open ? status("open", `${s.open} of ${s.cap} open`) : status("full", "Full");
}

/** How the open seats of a class with reserved ones divide. ASU's numbers don't say who they are reserved for. */
function reservedText(s) {
  if (!s.reserved || s.cancelled) return [];
  if (!s.open) return ["Has reserved seats"];
  if (!s.held) return ["None reserved"];
  if (s.held === s.open) return [s.open === 1 ? "Reserved" : "All reserved"];
  return [`${s.held} reserved`, `${s.open - s.held} unreserved`];
}

/** Replaces a table's rows without losing the keyboard user's place, as long as that control is still there. */
function redraw(body, rows) {
  const at = body.contains(document.activeElement) ? document.activeElement.id : "";
  body.replaceChildren(...rows);
  if (at) document.getElementById(at)?.focus({ preventScroll: true });
}

let choosing = false;

/** Which seats to hear about. Only classes with reserved seats have this choice. */
function wantPicker(s, value, changed) {
  const pick = el("select", {}, ...[["any", "Any seat"], ["general", "Unreserved seats only"], ["reserved", "Reserved seats only"]]
    .map(([v, text]) => el("option", { value: v, selected: v === value }, text)));
  // Redrawing the list would close a menu that is open.
  for (const e of ["pointerdown", "keydown"]) pick.addEventListener(e, () => { choosing = true; });
  for (const e of ["change", "blur"]) pick.addEventListener(e, () => { choosing = false; });
  pick.addEventListener("change", () => changed(pick));
  return el("label", { className: "want" }, "Alert me about", el("span", { className: "sr" }, ` ${s.course}, class ${s.nbr}`), pick);
}

/** For a watched class with seats open right now: what the next alert will be about. */
function openNote(w) {
  if (!w.open || w.cancelled) return "";
  const held = w.held ?? 0;
  const free = w.open - held;
  if (!w.reserved || (w.want === "any" && held && free)) return "Open now. You'll be notified if it fills and reopens.";
  if (w.want === "any") return held ? "Only reserved seats are open now. You'll be notified if any other seat opens." : "Open now. You'll be notified if a reserved seat opens too.";
  if (w.want === "reserved") return held ? "Reserved seats are open now. You'll be notified if they fill and reopen." : "";
  return free ? "Unreserved seats are open now. You'll be notified if they fill and reopen." : "";
}

function drawFound() {
  $("results").hidden = !found;
  $("form").classList.toggle("picking", Boolean(found?.sections.length));
  drawWatchButton();
  if (!found) return;
  const { sections, more, q } = found;
  const several = new Set(sections.map((s) => s.term)).size > 1;
  const watched = new Set(state.watches.map((w) => w.id));
  const title = sections[0]?.title ?? "";
  $("sections-table").hidden = !sections.length;
  $("results-title").textContent = sections.length ? `${sections[0].course} ${title}` : `No results for ${q}`;
  const notes = [];
  if (!sections.length) notes.push(`ASU lists no such class for ${semesters()}. Check the number.`);
  if (more) notes.push(`Showing the first ${sections.length} sections. If yours is missing, search for its 5-digit class number.`);
  if (sections.length > 1) notes.push("Select every section you'd take.");
  if (sections.some((s) => s.kind === "Laboratory" || s.kind === "Recitation")) notes.push("If the course has a lab or recitation, select the one you need too.");
  $("results-note").textContent = notes.join(" ");
  redraw($("sections"), sections.map((s) => {
    const id = idOf(s);
    const on = watched.has(id);
    const over = s.closesAt !== null && s.closesAt < now();
    const off = s.cancelled || over || on;
    if (off) picked.delete(id);
    const box = el("input", { type: "checkbox", id: `pick-${id}`, disabled: off, checked: on || picked.has(id) });
    box.setAttribute("aria-label", `${s.course}, class ${s.nbr}`);
    const choice = s.reserved && !off ? wantPicker(s, wants.get(id) ?? "any", (pick) => wants.set(id, pick.value)) : "";
    if (choice) {
      choice.hidden = !picked.has(id);
      choice.querySelector("select").id = `seats-${id}`;
    }
    const page = asuPage(s);
    page.id = `page-${id}`;
    const line = el("tr", { className: off ? "off" : picked.has(id) ? "can on" : "can" },
      el("td", {}, box),
      el("td", {}, el("strong", {}, s.nbr), small(s.kind), small(several ? termName(s.term) : ""), small(s.title !== title ? s.title : "")),
      el("td", {}, s.instructor),
      el("td", {}, s.when || s.where, small(s.when ? s.where : ""), small(s.dates), choice),
      el("td", {}, seats(s), flag(on ? "Watching" : over ? "Registration ended" : ""), ...reservedText(s).map(small)),
      el("td", {}, page));
    if (!off) {
      box.addEventListener("change", () => {
        picked[box.checked ? "add" : "delete"](id);
        line.classList.toggle("on", box.checked);
        if (choice) choice.hidden = !box.checked;
        say();
        drawWatchButton();
      });
      line.addEventListener("click", (e) => { if (e.target !== box && !e.target.closest("a, label")) box.click(); });
    }
    return line;
  }));
}

function drawWatchButton() {
  $("watch").textContent = picked.size > 1 ? `Watch these ${picked.size} classes` : "Watch this class";
}

/** After this long without a reading, a count is only the last one we know. The site aims for 8 minutes. */
const STALE_MS = 10 * 60_000;

/** What we can say about a watched class: "unknown" is never shown as full or open. */
function reading(w) {
  if (w.checkedAt === null) return state.asuDown ? "unknown" : "checking";
  return now() - w.checkedAt > STALE_MS ? "unknown" : "known";
}

const lastKnown = (w) => (w.cancelled ? "Last seen cancelled" : w.open ? `Last seen with ${w.open} of ${w.cap} open` : "Last seen full");

let drawn = "";

function drawWatches() {
  // Most refreshes change only the times. Leaving the rest alone keeps a screen reader's place.
  const looks = JSON.stringify([state.limit, config?.terms, state.watches.map((w) => [{ ...w, checkedAt: 0 }, reading(w)])]);
  if (looks === drawn) {
    state.watches.forEach((w) => { $("watches").querySelector(`[data-id="${w.id}"]`).dataset.at = w.checkedAt ?? ""; });
    return drawTimes();
  }
  drawn = looks;
  $("empty").hidden = state.watches.length > 0;
  $("empty").textContent = "No active watches. Classes you watch will be listed here with their current status.";
  $("mine").hidden = !state.watches.length;
  const n = state.watches.length;
  // Lists from before the limit was lowered can be longer.
  $("used").textContent = !state.limit ? "" : n > state.limit ? `${n} classes, limit for new ones is ${state.limit}` : `${n} of ${state.limit} classes`;
  redraw($("watches"), state.watches.map((w) => {
    const known = reading(w) === "known";
    const stop = el("button", { type: "button", id: `stop-${w.id}` }, "Stop");
    const page = asuPage(w);
    page.id = `asu-${w.id}`;
    stop.setAttribute("aria-label", `Stop watching ${w.course}, class ${w.nbr}`);
    stop.addEventListener("click", () => busy(stop, "Stopping", async () => {
      setState(await api("DELETE", `/api/watches?id=${encodeURIComponent(w.id)}`));
      say(`Stopped watching ${w.course}, class ${w.nbr}.`);
      drawFound();
      $("mine-title").focus();
    }));
    const choice = w.reserved && !w.cancelled ? wantPicker(w, w.want, async (pick) => {
      pick.disabled = true;
      try {
        setState(await api("PATCH", "/api/watches", { id: w.id, want: pick.value }));
        say(`Saved for ${w.course}, class ${w.nbr}.`);
      } catch (e) {
        drawn = "";
        drawWatches(); // Shows the saved choice again.
        say(e.message, true);
      }
      document.getElementById(`want-${w.id}`)?.focus();
    }) : "";
    if (choice) choice.querySelector("select").id = `want-${w.id}`;
    const checked = el("td", { className: "ago" });
    checked.dataset.id = w.id;
    checked.dataset.at = w.checkedAt ?? "";
    return el("tr", {},
      el("td", {}, el("strong", {}, w.course), small(w.title)),
      el("td", {}, [`Class ${w.nbr}`, w.kind].filter(Boolean).join(", "),
        small([w.when || w.where, w.instructor].filter(Boolean).join(", ")),
        small(termName(w.term)),
        flag(w.unlisted ? "ASU no longer lists this class. Check that it wasn't cancelled." : ""),
        flag(known ? openNote(w) : ""),
        choice),
      el("td", {}, ...(known ? [seats(w), ...reservedText(w).map(small)]
        : reading(w) === "checking" ? [status("wait", "Checking")]
        : [status("wait", "Unknown"), small(lastKnown(w))])),
      checked,
      el("td", {}, el("div", { className: "act" }, page, stop)));
  }));
  drawTimes();
}

function drawTimes() {
  for (const cell of $("watches").querySelectorAll(".ago")) {
    cell.textContent = cell.dataset.at ? ago(Number(cell.dataset.at)) : "Not yet checked";
  }
  $("pulse").textContent = !state.watches.length ? "" : state.paused ? "Checks are paused, because ASU's class search is limiting requests. Your list is saved."
    : state.asuDown ? "ASU's class search isn't responding. Still trying." : "";
}

function setState(next) {
  state = next;
  loaded = true;
  clockSkew = next.now - Date.now();
  $("full").hidden = !state.full;
  if (state.full) $("full-text").textContent = `Seat Scout is watching ${state.full} classes, the most it can right now. You can still add a class that someone else is already watching.`;
  drawWatches();
  drawAlerts();
}

// ---- A small secret: five quick taps on the gold seat ----

let taps = 0;
let lastTap = 0;
$("gold").addEventListener("click", (e) => {
  taps = e.timeStamp - lastTap < 1500 ? taps + 1 : 1;
  lastTap = e.timeStamp;
  if (taps === 5) {
    taps = 0; // Coming back should take five again.
    location.href = "/stats";
  }
});
$("gold").addEventListener("mousedown", (e) => e.preventDefault()); // Quick clicks would select the title.

// ---- Starting up ----

const isClassNumber = (text) => /^\d{5}$/.test(text);

async function findSections() {
  if (!config) await loadConfig();
  const q = $("q").value.trim().toUpperCase();
  const result = await api("GET", `/api/search?${new URLSearchParams({ q })}`);
  setTerms(result.terms);
  picked.clear();
  found = { ...result, q };
  // One match is what they were looking for, so select it.
  if (result.sections.length === 1) picked.add(idOf(result.sections[0]));
  drawFound();
  $("results-title").focus({ preventScroll: true });
}

$("form").addEventListener("submit", (e) => {
  e.preventDefault();
  busy($("find"), "Searching", findSections, fieldError);
});

$("watch").addEventListener("click", () => {
  const typed = $("q").value.trim();
  // A typed class number can be watched straight away, without searching first.
  const direct = !picked.size && isClassNumber(typed) && (!found || found.q !== typed);
  if (!picked.size && !direct) {
    if (found?.sections.length) return say("Select a section above first.", true);
    if (!typed) return fieldError("Enter a course or a 5-digit class number.");
    return void busy($("find"), "Searching", async () => {
      await findSections();
      if (found.sections.length) say("Now select your section above.");
    }, fieldError);
  }
  const room = Math.max(0, (state.limit ?? Infinity) - state.watches.length);
  if (picked.size > room) {
    return say(`You can watch up to ${state.limit} classes. ${room ? `You have room for ${room} more.` : "Stop watching one first."}`, true);
  }
  let wanted = direct ? [] : found.sections.filter((s) => picked.has(idOf(s)));
  busy($("watch"), "Adding", async () => {
    // Someone with a confirmed email can go on without browser notifications.
    const byEmail = state.email?.confirmed;
    if (!byEmail || !(samsungApp || unanswered)) {
      await allowPush().catch((e) => { if (!byEmail) throw new Error(`Not added. ${e.message}`); });
    }
    if (direct && config.terms.length === 1) wanted = [{ term: config.terms[0].value, nbr: typed }];
    else if (direct) {
      // ASU reuses class numbers, so the same one can be in two semesters.
      await findSections();
      if (!found.sections.length) return;
      if (found.sections.length > 1) return say("That number is used in more than one semester. Select yours above.");
      wanted = found.sections;
    }
    try {
      for (const { term, nbr } of wanted) {
        const want = wants.get(`${term}-${nbr}`);
        setState(await api("POST", "/api/watches", { term, nbr, want }));
        wants.delete(`${term}-${nbr}`);
        picked.delete(`${term}-${nbr}`);
      }
    } finally {
      if (found) drawFound();
    }
    say(wanted.length > 1 ? `Watching ${wanted.length} classes. We'll notify you when a seat opens.` : `Watching class ${wanted[0].nbr}. We'll notify you when a seat opens.`);
  }).then(drawWatchButton);
});

$("q").addEventListener("input", () => { fieldError(); say(); });
$("results-close").addEventListener("click", () => { found = null; picked.clear(); say(); drawFound(); $("q").focus(); });
$("alerts-on").addEventListener("click", () => busy($("alerts-on"), "Turning on", async () => { await allowPush(); await refresh(); }));
$("email-go").addEventListener("click", () => busy($("email-go"), state.email ? "Removing" : "Sending", async () => {
  emailError();
  if (state.email) return setState(await api("DELETE", "/api/email"));
  if (!$("email").value.trim()) throw new Error("Enter your email address.");
  setState(await api("PUT", "/api/email", { address: $("email").value }));
  $("email").value = "";
}, emailError));
$("email").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("email-go").click(); } });
$("email").addEventListener("input", () => emailError());
$("test").addEventListener("click", () => busy($("test"), "Sending", async () => {
  await navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {});
  const arrived = testArrives();
  await api("POST", "/api/test");
  say("Test notification sent. It should arrive in a few seconds.");
  say(await arrived
    ? `The test reached this browser. If no notification appeared, ${hiddenBy}`
    : "The test was sent, but hasn't reached this browser yet. Check that the browser is up to date, and that a VPN or ad blocker isn't stopping it.");
}));

async function refresh() {
  setState(await api("GET", "/api/state"));
}

/** ASU decides which semesters are open, so the site moves to a new one by itself. */
function setTerms(terms) {
  config.terms = terms;
  $("semester").textContent = `Searches ${semesters()}.`;
}

async function loadConfig() {
  config = await api("GET", "/api/config");
  setTerms(config.terms);
}

/** Counts this visit once a day. The dates stay in this browser; the server only adds one. */
function countVisit() {
  const today = new Date().toLocaleDateString("en-CA");
  const last = stored.get("seen");
  if (last === today || navigator.webdriver) return;
  stored.set("seen", today);
  if (stored.get("seen") !== today) return; // Storage is blocked, so every load would count again.
  api("POST", "/api/visit", { first: last === null }).catch(() => {});
}

countVisit();
drawAlerts();
try {
  await loadConfig();
  // Push addresses can change without notice, so confirm this one on every visit.
  if (canPush && Notification.permission === "granted") connectPush().then(refresh).catch(() => {});
} catch (e) {
  say(e.message, true);
}
await refresh().catch((e) => { if (!loaded) $("empty").textContent = e.message; });
setInterval(() => { if (!document.hidden && !choosing && (state.watches.length || state.email)) refresh().catch(() => {}); }, 30_000);
setInterval(drawTimes, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh().catch(() => {}); });
// Notifications can also be allowed or blocked in the browser's or phone's own settings while this page is open.
if (canPush) {
  let last = Notification.permission;
  setInterval(() => {
    if (!config || last === Notification.permission) return;
    last = Notification.permission;
    dismissed = unanswered = false;
    drawAlerts();
    if (last === "granted" && !state.alertsOn) connectPush().then(refresh).catch(() => {});
  }, 1000);
}
