import { DurableObject } from "cloudflare:workers";
import { AsuError, asuLink, newlyOpen, openTerms, parseQuery, pauseFor, readSection, search, WANTS, type Query, type Section, type Term, type Want } from "./asu.ts";
import { cleanEmail, mailReady, sendMail, type MailEnv } from "./mail.ts";
import { addressKey, createVapidKeys, send, validSubscription, vapidHeader, type SendResult, type Subscription, type VapidKeys } from "./push.ts";

export interface Env extends MailEnv {
  WATCHER: DurableObjectNamespace<Watcher>;
  ASU_API: string;
  /** The public address, used in links inside emails. */
  SITE_URL?: string;
  /** Set only by the end-to-end test, so it can stand in for a push service. */
  DEV_PUSH_ORIGIN?: string;
  /** Also only for that test: runs the clock this many times faster. */
  DEV_SPEED?: string;
  /** Also only for that test: a site that fills up sooner. */
  DEV_MAX_CLASSES?: string;
}

// One object holds everything: who watches what, the last seat counts, and the clock.
//
// The sizes below fit Cloudflare's free plan, which allows 50 outgoing requests per
// run and 100,000 stored rows per day. Seat counts are therefore kept in memory and
// written only when they change.
const TICK_MS = 15_000;
/** Each class is checked once a minute. The ticks in between take their share, so requests don't come in bursts. */
const CHECK_EVERY_TICKS = 4;
const CHECKS_PER_TICK = 30;
const RECHECKS_PER_TICK = 6;
const SENDS_PER_TICK = 13;
const PUSHES_PER_TICK = 10;
/** Also the most requests to ASU at any moment, counting people's searches. */
const PARALLEL = 5;
const MAX_BACKOFF_MS = 5 * 60_000;
/** Searches by everyone together, as requests that really reach ASU. */
const SEARCHES_PER_MINUTE = 120;
/** How long an answer from ASU is reused, the same as the time between checks. */
const REUSE_MS = 60_000;
const TERMS_REUSE_MS = 6 * 3_600_000;
const TERMS_RETRY_MS = 5 * 60_000;
const REPORT_MS = 10 * 60_000;
/** The page says this number too. Lists that were longer before the limit changed are cut once, from the bottom. */
const MAX_WATCHES = 6;
/** Said only to someone who reaches it. Listed nowhere else on purpose. */
const TESTS_PER_DAY = 5;
const TESTS_OVER = `There's a limit of ${TESTS_PER_DAY} test notifications a day. You can send more tomorrow.`;
const MAX_TERMS = 3;
/** The page gives this as the aim, not a promise. The last half minute is left as a margin. */
const LONGEST_WAIT_MS = 10 * 60_000;
/** Different classes watched by everyone together. */
const MAX_CLASSES = CHECKS_PER_TICK * (LONGEST_WAIT_MS / TICK_MS - 2);
/** Brevo's free plan allows 300 a day. Confirmations may use only part of that. */
const EMAILS_PER_DAY = 290;
const CONFIRMATIONS_PER_DAY = 80;
/** Brevo doesn't say at what hour its day starts, so after it refuses for lack of credit, we try again this much later. */
const EMAIL_RETRY_MS = 3_600_000;
/** An alert older than this is dropped: the seat is most likely gone. */
const ALERT_LIFE_MS = 15 * 60_000;
/** The privacy policy gives the next four times too. */
const DEAD_DEVICE_MS = 30 * 86_400_000;
const IDLE_DEVICE_MS = 30 * 86_400_000;
const UNCONFIRMED_MS = 2 * 86_400_000;
const IDLE_EMAIL_MS = 30 * 86_400_000;

interface Tracked {
  section: Section;
  /** The last reading that worked. */
  checkedAt: number;
  /** The last attempt. A class that fails waits its turn again like any other. */
  triedAt: number;
  /** When someone last had it on their screen. */
  seenAt: number;
  /** Checks in a row in which ASU did not list this section. */
  missing: number;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * visitor: a browser's first visit ever. visit: its first visit that day.
 * student: a browser that started watching something. watch: one class added to one list.
 * email: any email sent. confirmation: one asking someone to confirm their address.
 * opening: wanted seats seen opening. alert: one notification accepted for delivery.
 */
type Count = "visitor" | "visit" | "student" | "watch" | "opening" | "alert" | "email" | "confirmation";

/** Arizona stays on UTC-7 all year. */
const arizonaDay = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(0, 10);
const endOfToday = () => Date.parse(`${arizonaDay(Date.now())}T00:00:00-07:00`) + 86_400_000;

/**
 * What an alert email says, from the notification's words. Only key words are in capitals:
 * whole sentences of them, or many exclamation marks, make spam filters suspicious.
 */
function alertEmail(label: string, title: string, body: string, url?: string) {
  const subject = `${label}: ${title.replace(/open$/, "OPEN")}!`;
  const link = url ? `Open the class at ASU: ${url}\n\n` : "";
  return {
    subject,
    text: `${subject}\n\n${body.replace(/\breserved\b/i, "RESERVED")}\n\n${link}This does NOT hold the seat, so register soon if you still want it!`,
  };
}
/** Marks a notification that is about Seat Scout itself, not a seat. */
const NOTICE = "notice";
const keyOf = (term: string, nbr: string) => `${term}-${nbr}`;

const noActivity = () => ({ requests: 0, reused: 0, failed: 0, limited: 0, refused: 0 });

async function inParallel<T>(items: T[], work: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

export class Watcher extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private tracked = new Map<string, Tracked>();
  private vapid!: VapidKeys;
  private origin = "";
  private maxClasses = Number(this.env.DEV_MAX_CLASSES ?? MAX_CLASSES);
  private tick = TICK_MS / Number(this.env.DEV_SPEED ?? 1);
  /** Outages in a row, and when to check again after one. People can still search meanwhile. */
  private failures = 0;
  private quietUntil = 0;
  /** Set when ASU limits or refuses us. Nothing at all is asked before `until`, even after a restart. */
  private pause = { until: 0, strikes: 0, refused: false };
  private asking = 0;
  private waiting: (() => void)[] = [];
  /** What we asked ASU since the last report, for the logs. Only totals, nothing about people. */
  private activity = noActivity();
  private reportedAt = Date.now();
  private savedClock = "";
  private lastGoodCheck = 0;
  private lastCleanup = 0;
  private terms: { at: number; list: Term[] } | null = null;
  private askingTerms: Promise<Term[]> | null = null;
  private searches = new Map<string, { at: number; result: ReturnType<typeof search> }>();
  private recent = new Map<string, { at: number; section: Section }>();
  private hits = new Map<string, { since: number; count: number }>();
  private tokens = new Map<string, { at: number; header: string }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS devices (
          id TEXT PRIMARY KEY, sub TEXT, lost_at INTEGER, counted INTEGER NOT NULL DEFAULT 0, idle_since INTEGER
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS devices_by_endpoint ON devices (json_extract(sub, '$.endpoint'));
        CREATE INDEX IF NOT EXISTS devices_by_key ON devices (json_extract(sub, '$.key'));
        CREATE TABLE IF NOT EXISTS counts (
          day TEXT, name TEXT, n INTEGER NOT NULL, PRIMARY KEY (day, name)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS classes_ever (id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS watches (
          class TEXT, device TEXT, want TEXT NOT NULL DEFAULT 'any', PRIMARY KEY (class, device)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS watches_by_device ON watches (device);
        CREATE TABLE IF NOT EXISTS classes (id TEXT PRIMARY KEY, section TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS emails (
          device TEXT PRIMARY KEY, address TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
          confirmed INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
        ) WITHOUT ROWID;
        DROP TABLE IF EXISTS test_emails;
        CREATE TABLE IF NOT EXISTS email_outbox (
          id INTEGER PRIMARY KEY, device TEXT NOT NULL, message TEXT NOT NULL,
          created INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS tests_sent (
          day TEXT, device TEXT, n INTEGER NOT NULL, PRIMARY KEY (day, device)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS outbox (
          id INTEGER PRIMARY KEY, device TEXT NOT NULL, message TEXT NOT NULL,
          created INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0
        );
      `);
      if (this.setting("lists_cut_to") !== String(MAX_WATCHES)) {
        // The page shows each list in this order.
        this.sql.exec(
          `DELETE FROM watches WHERE (class, device) IN (SELECT class, device FROM
             (SELECT class, device, ROW_NUMBER() OVER (PARTITION BY device ORDER BY class) AS place FROM watches) WHERE place > ?)`,
          MAX_WATCHES,
        );
        this.sql.exec("DELETE FROM classes WHERE id NOT IN (SELECT class FROM watches)");
        this.saveSetting("lists_cut_to", String(MAX_WATCHES));
      }
      const saved = this.setting("vapid");
      this.vapid = saved ? JSON.parse(saved) : await createVapidKeys();
      if (!saved) this.saveSetting("vapid", JSON.stringify(this.vapid));
      this.origin = this.setting("origin") ?? "";
      this.pause = JSON.parse(this.setting("asu_pause") ?? "null") ?? this.pause;
      this.terms = JSON.parse(this.setting("terms") ?? "null");
      for (const row of this.sql.exec<{ id: string; section: string }>("SELECT id, section FROM classes")) {
        this.tracked.set(row.id, { section: JSON.parse(row.section), checkedAt: 0, triedAt: 0, seenAt: 0, missing: 0 });
      }
      this.loadClock();
    });
  }

  private setting(name: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE name = ?", name).toArray()[0]?.value;
  }

  private saveSetting(name: string, value: string) {
    this.sql.exec("INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)", name, value);
  }

  // ---- The clock ----

  /**
   * Cloudflare drops this object from memory after about 10 quiet seconds, which is shorter than a tick. Without
   * this, every wake-up would look like a fresh start and check again too soon. It is one row, whatever the number of classes.
   */
  private saveClock() {
    const clock = JSON.stringify({
      failures: this.failures,
      quietUntil: this.quietUntil,
      lastGoodCheck: this.lastGoodCheck,
      lastCleanup: this.lastCleanup,
      activity: this.activity,
      reportedAt: this.reportedAt,
      classes: [...this.tracked].map(([id, t]) => [id, t.checkedAt, t.triedAt, t.seenAt, t.missing]),
    });
    if (clock === this.savedClock) return;
    this.saveSetting("clock", clock);
    this.savedClock = clock;
  }

  private loadClock() {
    this.savedClock = this.setting("clock") ?? "";
    if (!this.savedClock) return;
    const { classes, ...rest } = JSON.parse(this.savedClock);
    Object.assign(this, rest);
    for (const [id, checkedAt, triedAt, seenAt, missing] of classes) {
      const t = this.tracked.get(id);
      if (t) Object.assign(t, { checkedAt, triedAt, seenAt, missing });
    }
  }

  async ensureRunning() {
    if (Date.now() - this.lastCleanup > 3_600_000) this.cleanUp(Date.now());
    const idle = !this.tracked.size && !this.anythingToSend();
    if (!idle && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 500);
  }

  async alarm() {
    const started = Date.now();
    // Book the next run first, so that a crash below cannot stop the watcher.
    await this.ctx.storage.setAlarm(started + this.tick);
    if (started - this.lastCleanup > 3_600_000) this.cleanUp(started);

    const due = started < this.resumeAt() ? [] : this.due(started);
    let failed = 0;
    let answered = 0;
    const opened: string[] = [];
    await inParallel(due, async (id) => {
      try {
        const now = await this.read(id);
        answered++;
        if (now && this.whoHears(id, now).length) opened.push(id);
        else if (now) this.record(id, now);
      } catch (e) {
        if (e instanceof AsuError && e.trouble !== "failed") return; // The pause deals with it.
        failed++;
        if (failed === 1) console.warn(e instanceof AsuError ? e.message : e);
      }
    });

    // ASU's counts sometimes blip, so an opening has to show up twice before anyone is woken.
    // Openings beyond the limit are left unrecorded, which means the next run sees them again.
    const confirm = opened.slice(0, RECHECKS_PER_TICK);
    for (const id of opened.slice(RECHECKS_PER_TICK)) {
      const t = this.tracked.get(id);
      if (t) t.triedAt = 0;
    }
    if (confirm.length) await new Promise((r) => setTimeout(r, 1500));
    await inParallel(confirm, async (id) => {
      try {
        const now = await this.read(id);
        if (!now) return;
        const wants = this.whoHears(id, now);
        if (wants.length) this.count("opening");
        for (const want of wants) this.queueAlerts(id, now, want);
        this.record(id, now);
      } catch {
        const t = this.tracked.get(id);
        if (t) t.triedAt = 0;
      }
    });

    await this.deliver();

    if (failed > answered) {
      // The extra bit is random, so that our tries don't line up with everyone else's after an outage.
      this.failures++;
      this.quietUntil = Date.now() + Math.min(this.tick * 2 ** this.failures, MAX_BACKOFF_MS) * (1 + Math.random() / 4);
    } else if (answered) this.failures = this.quietUntil = 0;
    this.report();
    this.saveClock();

    // Waking up reads every class again. With this many, that would use up the day's free database reads, so stay awake.
    if (this.tracked.size > CHECKS_PER_TICK * CHECK_EVERY_TICKS) {
      await new Promise((r) => setTimeout(r, started + this.tick - 500 - Date.now()));
    }

    if (this.anythingToSend()) return;
    if (!this.tracked.size) await this.ctx.storage.deleteAlarm();
    // The hourly cleanup goes on during a long pause.
    else if (this.resumeAt() > started + this.tick) await this.ctx.storage.setAlarm(Math.min(this.resumeAt(), started + 3_600_000));
  }

  private resumeAt() {
    return Math.max(this.pause.until, this.quietUntil);
  }

  /** The classes to check in this run, longest wait first. After any trouble, one is enough to see if ASU is back. */
  private due(now: number): string[] {
    const share = this.failures || this.pause.strikes ? 1 : Math.min(Math.ceil(this.tracked.size / CHECK_EVERY_TICKS), CHECKS_PER_TICK);
    const due: string[] = [];
    const waiting = [...this.tracked.entries()]
      .filter(([, t]) => now - t.triedAt >= this.tick * CHECK_EVERY_TICKS - 1000)
      .sort((a, b) => a[1].triedAt - b[1].triedAt);
    for (const [id, t] of waiting.slice(0, CHECKS_PER_TICK)) {
      if (due.length >= share) break;
      if (now - t.seenAt < 2 * REUSE_MS || this.reachable(id)) due.push(id);
      else t.triedAt = now; // Nobody is looking and nobody could be alerted.
    }
    return due;
  }

  /** True if at least one person watching this class can get an alert. */
  private reachable(id: string): boolean {
    return this.sql.exec(
      `SELECT 1 FROM watches w LEFT JOIN devices d ON d.id = w.device LEFT JOIN emails e ON e.device = w.device
       WHERE w.class = ? AND (d.sub IS NOT NULL OR e.confirmed = 1) LIMIT 1`, id).toArray().length > 0;
  }

  // ---- Asking ASU ----

  /** Every request to ASU goes through here: a few at a time, and none while a pause lasts. */
  private async ask<T>(request: () => Promise<T>): Promise<T> {
    while (this.asking >= PARALLEL) await new Promise<void>((go) => this.waiting.push(go));
    this.asking++;
    const started = Date.now();
    try {
      if (started < this.pause.until) throw new AsuError("Not asking ASU during a pause", "paused");
      this.activity.requests++;
      const answer = await request();
      if (this.pause.strikes && started >= this.pause.until) {
        console.log("ASU class search answers again");
        this.setPause({ until: 0, strikes: 0, refused: false });
      }
      return answer;
    } catch (e) {
      if (e instanceof AsuError && e.trouble !== "paused") {
        this.activity[e.trouble]++;
        if (e.trouble !== "failed") this.stepBack(e, started);
      }
      throw e;
    } finally {
      this.asking--;
      this.waiting.shift()?.();
    }
  }

  private stepBack(e: AsuError, asked: number) {
    // Requests sent together often fail together. That counts as one time, but the longest wait still holds.
    const again = asked < this.pause.until;
    const strikes = again ? this.pause.strikes : this.pause.strikes + 1;
    const until = Date.now() + pauseFor(e, strikes - 1, this.tick / TICK_MS);
    if (again && until <= this.pause.until) return;
    this.setPause({ until, strikes, refused: e.trouble === "refused" });
    console.warn(`${e.message}. Not asking again for ${Math.round((until - Date.now()) / 1000)} s`);
  }

  private setPause(pause: typeof this.pause) {
    this.pause = pause;
    this.saveSetting("asu_pause", JSON.stringify(pause));
  }

  private report() {
    const now = Date.now();
    if (now - this.reportedAt < REPORT_MS) return;
    console.log(JSON.stringify({
      report: "asu",
      minutes: Math.round((now - this.reportedAt) / 60_000),
      classes: this.tracked.size,
      ...this.activity,
      waiting: Math.max(0, Math.round((this.resumeAt() - now) / 1000)),
    }));
    this.activity = noActivity();
    this.reportedAt = now;
  }

  private async read(id: string): Promise<Section | null> {
    const t = this.tracked.get(id);
    if (!t) return null;
    t.triedAt = Date.now();
    const now = await this.ask(() => readSection(this.env.ASU_API, t.section.term, t.section.nbr));
    t.checkedAt = this.lastGoodCheck = Date.now();
    t.missing = now ? 0 : t.missing + 1;
    return now;
  }

  /** The choices, among the people watching this class, that the new reading is an opening for. */
  private whoHears(id: string, now: Section): Want[] {
    const before = this.tracked.get(id)?.section;
    const wants = before ? WANTS.filter((want) => newlyOpen(before, now, want)) : [];
    if (!wants.length) return wants;
    const watched = this.sql.exec<{ want: string }>("SELECT DISTINCT want FROM watches WHERE class = ?", id).toArray();
    return wants.filter((want) => watched.some((w) => w.want === want));
  }

  private record(id: string, now: Section) {
    const t = this.tracked.get(id);
    if (!t) return; // The last watcher left while the check was running.
    const next = JSON.stringify(now);
    if (JSON.stringify(t.section) !== next) this.sql.exec("UPDATE classes SET section = ? WHERE id = ?", next, id);
    t.section = now;
  }

  // ---- Alerts ----

  private queueAlerts(id: string, s: Section, want: Want) {
    const kind = s.reserved ? want : "any";
    const n = kind === "any" ? s.open : kind === "reserved" ? s.held : s.open - s.held;
    const seats = `${n} ${{ any: "", general: "unreserved ", reserved: "reserved " }[kind]}${n === 1 ? "seat" : "seats"}`;
    const all = s.held === s.open;
    const message = JSON.stringify({
      title: `${s.course} has ${seats} open`,
      body: [
        `Class ${s.nbr}`,
        s.instructor,
        s.when,
        kind === "general" || !s.held
          ? ""
          : kind === "reserved" || (all && s.open === 1)
            ? "Reserved for certain students, so check that you qualify"
            : `${all ? "All" : s.held} of them are reserved for certain students, so check that you qualify`,
      ]
        .filter(Boolean)
        .join(", "),
      url: asuLink(s.term, s.nbr),
      tag: id,
    });
    this.sql.exec(
      `INSERT INTO outbox (device, message, created)
       SELECT w.device, ?, ? FROM watches w JOIN devices d ON d.id = w.device
       WHERE w.class = ? AND w.want = ? AND d.sub IS NOT NULL`,
      message,
      Date.now(),
      id,
      want,
    );
    if (!mailReady(this.env)) return;
    this.sql.exec(
      `INSERT INTO email_outbox (device, message, created)
       SELECT w.device, ?, ? FROM watches w JOIN emails e ON e.device = w.device
       WHERE w.class = ? AND w.want = ? AND e.confirmed = 1`,
      message,
      Date.now(),
      id,
      want,
    );
  }

  private anythingToSend() {
    return this.pendingAlerts(1).length > 0 || this.pendingEmails(1).length > 0;
  }

  private pendingEmails(limit: number) {
    return this.sql
      .exec<{ id: number; message: string; created: number; address: string | null; token: string | null }>(
        `SELECT o.id, o.message, o.created, e.address, e.token
         FROM email_outbox o LEFT JOIN emails e ON e.device = o.device AND e.confirmed = 1 ORDER BY o.tries, o.id LIMIT ?`,
        limit,
      )
      .toArray();
  }

  private pendingAlerts(limit: number) {
    return this.sql
      .exec<{ id: number; device: string; message: string; tries: number; created: number; sub: string | null }>(
        `SELECT o.id, o.device, o.message, o.tries, o.created, d.sub
         FROM outbox o LEFT JOIN devices d ON d.id = o.device ORDER BY o.tries, o.id LIMIT ?`,
        limit,
      )
      .toArray();
  }

  private async deliver() {
    const pushes = this.pendingAlerts(PUSHES_PER_TICK);
    await inParallel(this.pendingEmails(SENDS_PER_TICK - pushes.length), async (m) => {
      const stale = Date.now() - m.created > ALERT_LIFE_MS;
      let result: SendResult = "rejected";
      if (!stale && m.address && m.token) {
        const { title, body, url } = JSON.parse(m.message);
        const { subject, text } = alertEmail("SEAT ALERT", title, body, url);
        result = await this.email(m.address, m.token, subject, text);
      }
      if (result === "retry") this.sql.exec("UPDATE email_outbox SET tries = tries + 1 WHERE id = ?", m.id);
      else this.sql.exec("DELETE FROM email_outbox WHERE id = ?", m.id);
      if (result === "sent") this.count("alert");
    });
    await inParallel(pushes, async (a) => {
      const stale = Date.now() - a.created > ALERT_LIFE_MS;
      const result = stale || !a.sub ? "rejected" : await this.push(a.device, JSON.parse(a.sub), a.message);
      if (result === "retry") this.sql.exec("UPDATE outbox SET tries = tries + 1 WHERE id = ?", a.id);
      else this.sql.exec("DELETE FROM outbox WHERE id = ?", a.id);
      if (result === "sent" && JSON.parse(a.message).tag !== NOTICE) this.count("alert");
    });
  }

  private async push(device: string, sub: Subscription, message: string) {
    const host = new URL(sub.endpoint).origin;
    let token = this.tokens.get(host);
    if (!token || Date.now() - token.at > 6 * 3_600_000) {
      token = { at: Date.now(), header: await vapidHeader(sub.endpoint, this.site(), this.vapid) };
      this.tokens.set(host, token);
    }
    const result = await send(sub, message, token.header);
    if (result === "gone") {
      // Only forget the address that failed; the browser may have sent a newer one meanwhile.
      this.sql.exec(
        "UPDATE devices SET sub = NULL, lost_at = ? WHERE id = ? AND sub = ?",
        Date.now(),
        device,
        JSON.stringify(sub),
      );
    }
    return result;
  }

  // ---- Email ----

  private async email(to: string, token: string, subject: string, text: string): Promise<SendResult> {
    if (this.emailsBackAt()) return "rejected";
    this.count("email"); // Counted first, so parallel sends can't pass the limit together.
    if (this.today("email") >= EMAILS_PER_DAY) this.emailsRanOut(endOfToday());
    const site = this.site();
    const result = await sendMail(this.env, {
      to,
      subject,
      text,
      stopUrl: `${site}/email?stop=${token}`,
      oneClickStop: `${site}/api/email/stop?token=${token}`,
    });
    if (result !== "full") return result;
    this.emailsRanOut(Date.now() + EMAIL_RETRY_MS);
    return "rejected";
  }

  /** When emails can go out again, or null if they can now. */
  private emailsBackAt(): number | null {
    const until = Number(this.setting("emails_back_at") ?? 0);
    return until > Date.now() ? until : null;
  }

  /** Stops emails until then. Once a day, it also tells everyone who relies on email and can get a notification. */
  private emailsRanOut(until: number) {
    this.saveSetting("emails_back_at", String(until));
    const today = arizonaDay(Date.now());
    if (this.setting("emails_out_told") === today) return;
    this.saveSetting("emails_out_told", today);
    console.warn("out of emails for today");
    const message = JSON.stringify({
      title: "Email alerts are paused for today",
      body: "Seat Scout has sent all the emails it can today. They should be back tomorrow. You'll still get notifications on this device.",
      url: "/",
      tag: NOTICE,
    });
    // It starts at one try, so that seat alerts go first.
    this.sql.exec(
      `INSERT INTO outbox (device, message, created, tries)
       SELECT d.id, ?, ?, 1 FROM devices d JOIN emails e ON e.device = d.id
       WHERE d.sub IS NOT NULL AND e.confirmed = 1 AND d.id IN (SELECT device FROM watches)`,
      message,
      Date.now(),
    );
  }

  private site() {
    return this.env.SITE_URL ?? this.origin;
  }

  private savedEmail(device: string) {
    const row = this.sql
      .exec<{ address: string; confirmed: number }>("SELECT address, confirmed FROM emails WHERE device = ?", device)
      .toArray()[0];
    return row ? { address: row.address, confirmed: row.confirmed === 1 } : null;
  }

  private async addEmail(device: string, value: unknown) {
    if (!mailReady(this.env)) throw new HttpError(404, "Email alerts aren't available.");
    const address = cleanEmail(value);
    if (!address) throw new HttpError(400, "Enter a full email address.");
    const saved = this.savedEmail(device);
    if (saved?.confirmed && saved.address === address) return;
    const full = "Seat Scout has sent all the emails it can for today. Try again tomorrow. Notifications still work.";
    if (this.today("confirmation") >= CONFIRMATIONS_PER_DAY || this.emailsBackAt()) throw new HttpError(503, full);
    const token = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.count("confirmation");
    const result = await this.email(
      address,
      token,
      "CONFIRM your Seat Scout alerts!",
      `Someone, hopefully you, asked Seat Scout to email this address when an ASU class opens.\n\nCONFIRM YOUR EMAIL: ${this.site()}/email?confirm=${token}\n\nYou WON'T get any alerts by email until you open that link and press Confirm!\n\nIf it wasn't you, ignore this message and you won't get any more.`,
    );
    if (result === "rejected" && this.emailsBackAt()) throw new HttpError(503, full);
    if (result !== "sent") throw new HttpError(502, "The confirmation email couldn't be sent. Check the address, or try again later.");
    this.sql.exec("INSERT OR IGNORE INTO devices (id) VALUES (?)", device);
    this.sql.exec(
      "INSERT OR REPLACE INTO emails (device, address, token, confirmed, created) VALUES (?, ?, ?, 0, ?)",
      device,
      address,
      token,
      Date.now(),
    );
  }

  // ---- Anonymous totals ----

  private today(name: Count) {
    return (
      this.sql
        .exec<{ n: number }>("SELECT n FROM counts WHERE day = ? AND name = ?", arizonaDay(Date.now()), name)
        .toArray()[0]?.n ?? 0
    );
  }

  private count(name: Count) {
    this.sql.exec(
      "INSERT INTO counts (day, name, n) VALUES (?, ?, 1) ON CONFLICT (day, name) DO UPDATE SET n = n + 1",
      arizonaDay(Date.now()),
      name,
    );
  }

  /** Totals and a day-by-day list. Nothing here can be traced to a person. */
  private stats() {
    const one = (query: string, ...args: string[]) =>
      this.sql.exec<{ n: number | null }>(query, ...args).one().n ?? 0;
    const total = (name: Count) => one("SELECT SUM(n) AS n FROM counts WHERE name = ?", name);
    const since = arizonaDay(Date.now() - 29 * 86_400_000);
    const byDay = new Map(
      this.sql
        .exec<{ day: string; n: number }>("SELECT day, n FROM counts WHERE name = 'visit' AND day >= ?", since)
        .toArray()
        .map((r) => [r.day, r.n]),
    );
    return {
      since: this.sql.exec<{ day: string | null }>("SELECT MIN(day) AS day FROM counts").one().day,
      visitors: total("visitor"),
      students: total("student"),
      watches: total("watch"),
      classes: one("SELECT COUNT(*) AS n FROM classes_ever"),
      openings: total("opening"),
      alerts: total("alert"),
      watchingNow: this.tracked.size,
      days: Array.from({ length: 30 }, (_, i) => {
        const day = arizonaDay(Date.now() - (29 - i) * 86_400_000);
        return { day, visitors: byDay.get(day) ?? 0 };
      }),
    };
  }

  // ---- Housekeeping ----

  private cleanUp(now: number) {
    this.lastCleanup = now;
    for (const [id, t] of this.tracked) {
      if (t.section.closesAt !== null && t.section.closesAt < now) {
        this.sql.exec("DELETE FROM watches WHERE class = ?", id);
        this.dropIfUnwatched(id);
      }
    }
    this.sql.exec("DELETE FROM tests_sent WHERE day < ?", arizonaDay(now));
    this.sql.exec("DELETE FROM emails WHERE confirmed = 0 AND created < ?", now - UNCONFIRMED_MS);
    this.sql.exec(
      "DELETE FROM emails WHERE created < ? AND NOT EXISTS (SELECT 1 FROM watches w WHERE w.device = emails.device)",
      now - IDLE_EMAIL_MS,
    );
    // A browser with no classes has no use for its notification address. Opening the site starts the wait again.
    this.sql.exec("UPDATE devices SET idle_since = NULL WHERE idle_since IS NOT NULL AND id IN (SELECT device FROM watches)");
    this.sql.exec(
      "UPDATE devices SET idle_since = ? WHERE idle_since IS NULL AND sub IS NOT NULL AND id NOT IN (SELECT device FROM watches)",
      now,
    );
    this.sql.exec("UPDATE devices SET sub = NULL, idle_since = NULL WHERE idle_since < ?", now - IDLE_DEVICE_MS);
    const dead = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM devices WHERE lost_at < ? AND id NOT IN (SELECT device FROM emails WHERE confirmed = 1)",
        now - DEAD_DEVICE_MS,
      )
      .toArray();
    for (const { id } of dead) {
      const classes = this.sql.exec<{ class: string }>("SELECT class FROM watches WHERE device = ?", id).toArray();
      this.sql.exec("DELETE FROM watches WHERE device = ?", id);
      this.sql.exec("DELETE FROM devices WHERE id = ?", id);
      for (const c of classes) this.dropIfUnwatched(c.class);
    }
  }

  private dropIfUnwatched(id: string) {
    if (this.sql.exec("SELECT 1 FROM watches WHERE class = ? LIMIT 1", id).toArray().length) return;
    this.sql.exec("DELETE FROM classes WHERE id = ?", id);
    this.tracked.delete(id);
  }

  // ---- HTTP ----

  async fetch(req: Request): Promise<Response> {
    try {
      const body = await this.route(req, new URL(req.url));
      return Response.json(body, { headers: { "Cache-Control": "no-store" } });
    } catch (e) {
      if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
      if (e instanceof AsuError) {
        if (e.trouble === "failed") console.warn(e.message);
        const error = Date.now() >= this.pause.until ? "ASU's class search isn't responding. Try again in a minute."
          : this.pause.refused ? "ASU's class search isn't accepting our requests right now, so we've paused. Try again later."
          : "ASU's class search asked us to slow down, so we've paused for a bit. Try again later.";
        return Response.json({ error }, { status: 502 });
      }
      console.error(e);
      return Response.json({ error: "Something went wrong. Try again." }, { status: 500 });
    }
  }

  private async route(req: Request, url: URL): Promise<unknown> {
    if (!this.env.SITE_URL && url.origin !== this.origin && (url.protocol === "https:" || this.env.DEV_PUSH_ORIGIN)) {
      this.origin = url.origin;
      this.saveSetting("origin", url.origin);
      this.tokens.clear();
    }
    const route = `${req.method} ${url.pathname}`;
    const ip = req.headers.get("CF-Connecting-IP") ?? "local";

    switch (route) {
      case "GET /api/config":
        return { pushKey: this.vapid.publicKey, terms: await this.getTerms(), email: mailReady(this.env) };

      case "GET /api/stats":
        return this.stats();

      case "POST /api/visit": {
        // The browser remembers whether it has been here before, so no visitor is stored.
        this.limit(`visit ${ip}`, 20);
        if (/bot|crawl|spider|headless|preview|lighthouse/i.test(req.headers.get("User-Agent") ?? "bot")) return { ok: true };
        const { first } = await this.json(req);
        this.count("visit");
        if (first === true) this.count("visitor");
        return { ok: true };
      }

      case "GET /api/search":
        this.limit(ip, 40);
        return this.search(url.searchParams.get("q") ?? "");

      case "GET /api/state":
        return this.state(this.device(req));

      case "PUT /api/device": {
        this.limit(ip, 40);
        const sub = await this.json(req);
        if (!validSubscription(sub, this.env.DEV_PUSH_ORIGIN)) {
          throw new HttpError(400, "This browser's notification address isn't supported.");
        }
        await this.saveDevice(this.device(req), sub);
        return { ok: true };
      }

      case "POST /api/device/moved": {
        // Sent by the service worker when the browser replaces its push address by itself.
        this.limit(ip, 40);
        const { from, to } = await this.json(req);
        if (typeof from !== "string" || !validSubscription(to, this.env.DEV_PUSH_ORIGIN)) {
          throw new HttpError(400, "Bad request");
        }
        const moved = this.sql.exec<{ id: string }>("SELECT id FROM devices WHERE json_extract(sub, '$.endpoint') = ?", from).toArray()[0];
        if (moved) await this.saveDevice(moved.id, to);
        return { ok: true };
      }

      case "PUT /api/email": {
        this.limit(`email ${ip}`, 5);
        const id = this.device(req);
        await this.addEmail(id, (await this.json(req)).address);
        return this.state(id);
      }

      case "DELETE /api/email": {
        const id = this.device(req);
        this.sql.exec("DELETE FROM emails WHERE device = ?", id);
        return this.state(id);
      }

      case "POST /api/email/confirm": {
        this.limit(ip, 40);
        const token = url.searchParams.get("token") ?? "";
        if (!this.sql.exec("UPDATE emails SET confirmed = 1 WHERE token = ?", token).rowsWritten) {
          throw new HttpError(404, "This link has expired or was replaced by a newer one. Add your email again on Seat Scout.");
        }
        return { ok: true };
      }

      case "POST /api/email/stop":
        // Also called by mail apps' own unsubscribe buttons. Succeeds even if the address is already gone.
        this.sql.exec("DELETE FROM emails WHERE token = ?", url.searchParams.get("token") ?? "");
        return { ok: true };

      case "POST /api/test": {
        this.limit(ip, 40);
        const id = this.device(req);
        const day = arizonaDay(Date.now());
        const sent = this.sql.exec<{ n: number }>("SELECT n FROM tests_sent WHERE day = ? AND device = ?", day, id).toArray()[0]?.n ?? 0;
        if (sent >= TESTS_PER_DAY) throw new HttpError(429, TESTS_OVER);
        const sub = this.subscription(id);
        if (!sub) throw new HttpError(409, "Turn on notifications first.");
        const message = { title: "Alerts are working", body: "This is how you'll hear about an open seat.", url: "/", tag: "test" };
        const result = await this.push(id, sub, JSON.stringify(message));
        if (result !== "sent") throw new HttpError(502, "The test alert could not be delivered. Turn notifications off and on, then try again.");
        this.sql.exec("INSERT INTO tests_sent (day, device, n) VALUES (?, ?, 1) ON CONFLICT (day, device) DO UPDATE SET n = n + 1", day, id);
        return { over: sent + 1 >= TESTS_PER_DAY ? TESTS_OVER : null };
      }

      case "POST /api/watches": {
        this.limit(ip, 40);
        const { term, nbr, want } = await this.json(req);
        const id = this.device(req);
        await this.watch(id, term, nbr, this.want(want));
        return this.state(id);
      }

      case "PATCH /api/watches": {
        this.limit(ip, 40);
        const { id: cls, want } = await this.json(req);
        const id = this.device(req);
        if (typeof cls !== "string") throw new HttpError(400, "Bad request");
        this.sql.exec("UPDATE watches SET want = ? WHERE class = ? AND device = ?", this.want(want), cls, id);
        return this.state(id);
      }

      case "DELETE /api/watches": {
        const id = this.device(req);
        const cls = url.searchParams.get("id") ?? "";
        this.sql.exec("DELETE FROM watches WHERE class = ? AND device = ?", cls, id);
        this.dropIfUnwatched(cls);
        return this.state(id);
      }
    }
    throw new HttpError(404, "Not found");
  }

  private state(device: string) {
    const rows = this.sql.exec<{ class: string; want: string }>("SELECT class, want FROM watches WHERE device = ? ORDER BY class", device).toArray();
    return {
      limit: MAX_WATCHES,
      full: this.tracked.size >= this.maxClasses ? this.maxClasses : null,
      emailsOut: this.emailsBackAt() !== null,
      alertsOn: this.subscription(device) !== null,
      email: this.savedEmail(device),
      asuDown: this.failures > 1 || this.pause.strikes > 0,
      paused: Date.now() < this.pause.until,
      lastGoodCheck: this.lastGoodCheck || null,
      now: Date.now(),
      watches: rows.flatMap(({ class: id, want }) => {
        const t = this.tracked.get(id);
        if (!t) return [];
        const { section, checkedAt, missing } = t;
        t.seenAt = Date.now();
        return [{ id, want, ...section, checkedAt: checkedAt || null, unlisted: missing >= 3, link: asuLink(section.term, section.nbr) }];
      }),
    };
  }

  private want(value: unknown): Want {
    const want = WANTS.find((w) => w === (value ?? "any"));
    if (!want) throw new HttpError(400, "Bad request");
    return want;
  }

  private async watch(device: string, term: unknown, nbr: unknown, want: Want) {
    if (typeof term !== "string" || typeof nbr !== "string" || !/^\d{4}$/.test(term) || !/^\d{5}$/.test(nbr)) {
      throw new HttpError(400, "That isn't a class number.");
    }
    if (!this.subscription(device) && !this.savedEmail(device)?.confirmed) {
      throw new HttpError(409, "Turn on notifications or confirm your email first.");
    }

    const id = keyOf(term, nbr);
    const { section, at } = this.known(id) ?? (await this.lookUp(term, nbr));
    if (!section) throw new HttpError(404, "ASU doesn't list that class number for this semester.");
    if (section.cancelled) throw new HttpError(409, "ASU has cancelled this section.");
    if (section.closesAt !== null && section.closesAt < Date.now()) {
      throw new HttpError(409, "Registration for this section has already ended.");
    }

    const mine = this.sql.exec<{ class: string }>("SELECT class FROM watches WHERE device = ?", device).toArray();
    if (mine.some((w) => w.class === id)) return;
    if (mine.length >= MAX_WATCHES) throw new HttpError(409, `You can watch ${MAX_WATCHES} classes at a time. Remove one first.`);
    if (!this.tracked.has(id)) {
      if (this.tracked.size >= this.maxClasses) {
        throw new HttpError(503, `Seat Scout is already watching ${this.maxClasses} classes, the most it can right now. The developer is working on expanding it so more people can watch more classes. Try again later.`);
      }
      this.sql.exec("INSERT INTO classes (id, section) VALUES (?, ?)", id, JSON.stringify(section));
      this.tracked.set(id, { section, checkedAt: at, triedAt: at, seenAt: at, missing: 0 });
    }
    this.sql.exec("INSERT INTO watches (class, device, want) VALUES (?, ?, ?)", id, device, want);
    this.count("watch");
    this.sql.exec("INSERT OR IGNORE INTO classes_ever (id) VALUES (?)", id);
    if (this.sql.exec("UPDATE devices SET counted = 1 WHERE id = ? AND counted = 0", device).rowsWritten) this.count("student");
    await this.ensureRunning();
  }

  /** A section that is being watched, or that a search has just shown. */
  private known(id: string): { section: Section; at: number } | undefined {
    const t = this.tracked.get(id);
    if (t) return { section: t.section, at: t.checkedAt };
    const recent = this.recent.get(id);
    if (!recent || Date.now() - recent.at > REUSE_MS) return;
    this.activity.reused++;
    return recent;
  }

  private async lookUp(term: string, nbr: string): Promise<{ section: Section | null; at: number }> {
    const { sections } = await this.searchTerm(term, { nbr });
    return { section: sections.find((s) => s.nbr === nbr && s.term === term) ?? null, at: Date.now() };
  }

  private async getTerms(): Promise<Term[]> {
    if (this.terms && Date.now() - this.terms.at < TERMS_REUSE_MS) return this.terms.list;
    this.askingTerms ??= this.ask(() => openTerms(this.env.ASU_API)).then((list) => {
      this.terms = { at: Date.now(), list };
      this.saveSetting("terms", JSON.stringify(this.terms));
      return list;
    }).finally(() => { this.askingTerms = null; });
    try {
      return await this.askingTerms;
    } catch (e) {
      if (!this.terms) throw e;
      this.terms.at = Date.now() - TERMS_REUSE_MS + TERMS_RETRY_MS; // An old list is better than none.
      return this.terms.list;
    }
  }

  /** Looks through every semester ASU has open, newest first, so nobody has to pick one. */
  private async search(q: string) {
    const query = parseQuery(q);
    if (!query) throw new HttpError(400, "Enter a course like CHE 211, or a 5-digit class number.");

    const terms = (await this.getTerms()).slice(-MAX_TERMS).reverse();
    const found = await Promise.all(terms.map((t) => this.searchTerm(t.value, query)));
    const all = found.flatMap((f) => f.sections);
    // Between semesters, the old one's sections would only be in the way.
    const running = all.filter((s) => s.closesAt === null || s.closesAt >= Date.now());
    const sections = terms.length > 1 && running.length ? running : all;
    return {
      terms,
      more: found.some((f) => f.total > f.sections.length),
      sections: sections.map((s) => ({ ...s, link: asuLink(s.term, s.nbr) })),
    };
  }

  private searchTerm(term: string, query: Query) {
    const now = Date.now();
    for (const saved of [this.searches, this.recent]) for (const [k, v] of saved) if (now - v.at > REUSE_MS) saved.delete(k);
    const key = `${term} ${JSON.stringify(query)}`;
    let hit = this.searches.get(key);
    if (hit) this.activity.reused++;
    else {
      this.limit("searches", SEARCHES_PER_MINUTE);
      hit = { at: now, result: this.ask(() => search(this.env.ASU_API, term, query)) };
      this.searches.set(key, hit);
      hit.result.then(
        ({ sections }) => { for (const s of sections) this.recent.set(keyOf(s.term, s.nbr), { at: Date.now(), section: s }); },
        () => this.searches.delete(key),
      );
    }
    return hit.result;
  }

  /** The random id a browser made for itself. It is the only thing that links a person to a list. */
  private device(req: Request): string {
    const id = req.headers.get("X-Device") ?? "";
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, "Reload the page and try again.");
    return id;
  }

  private subscription(device: string): Subscription | null {
    const row = this.sql.exec<{ sub: string | null }>("SELECT sub FROM devices WHERE id = ?", device).toArray()[0];
    return row?.sub ? JSON.parse(row.sub) : null;
  }

  private pack({ endpoint, keys }: Subscription) {
    return JSON.stringify({ endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, key: addressKey(endpoint) });
  }

  /**
   * Only an address that its push service accepts is saved, and each address has one list. Otherwise a script
   * could make up browsers and take every class spot.
   */
  private async saveDevice(id: string, sub: Subscription) {
    const packed = this.pack(sub);
    this.sql.exec("UPDATE devices SET idle_since = NULL WHERE id = ? AND idle_since IS NOT NULL", id);
    if (JSON.stringify(this.subscription(id)) === packed) return;
    // A browser that lost its random id keeps its address, so its list and email follow it to the new id.
    const key = addressKey(sub.endpoint);
    const holder = () => this.sql.exec<{ id: string }>("SELECT id FROM devices WHERE json_extract(sub, '$.key') = ?", key).toArray()[0]?.id;
    if (!holder()) {
      const hello = { title: "Notifications are on", body: "This is where you'll hear about an open seat.", url: "/", tag: NOTICE };
      if ((await this.push(id, sub, JSON.stringify(hello))) !== "sent") {
        throw new HttpError(502, "Your browser's notification service didn't accept our first notification. Try again in a minute.");
      }
    }
    const old = holder(); // Asked again, because another request may have saved it during the wait.
    if (old && old !== id) this.moveDevice(old, id);
    this.sql.exec(
      `INSERT INTO devices (id, sub) VALUES (?, ?)
       ON CONFLICT (id) DO UPDATE SET sub = excluded.sub, lost_at = NULL`, id, packed);
  }

  private moveDevice(from: string, to: string) {
    for (const table of ["watches", "emails", "outbox", "email_outbox", "tests_sent"]) {
      this.sql.exec(`UPDATE OR IGNORE ${table} SET device = ? WHERE device = ?`, to, from);
    }
    // What is left was on both.
    for (const table of ["watches", "emails"]) this.sql.exec(`DELETE FROM ${table} WHERE device = ?`, from);
    this.sql.exec("DELETE FROM devices WHERE id = ?", from);
    const over = this.sql.exec<{ class: string }>("SELECT class FROM watches WHERE device = ? ORDER BY class LIMIT -1 OFFSET ?", to, MAX_WATCHES).toArray();
    for (const c of over) {
      this.sql.exec("DELETE FROM watches WHERE class = ? AND device = ?", c.class, to);
      this.dropIfUnwatched(c.class);
    }
  }

  private async json(req: Request): Promise<any> {
    const text = await req.text();
    try {
      const v = text.length < 5000 ? JSON.parse(text) : null;
      if (v && typeof v === "object") return v;
    } catch {}
    throw new HttpError(400, "Bad request");
  }

  private limit(who: string, perMinute: number) {
    const now = Date.now();
    if (this.hits.size > 5000) this.hits.clear();
    const h = this.hits.get(who);
    if (!h || now - h.since > 60_000) this.hits.set(who, { since: now, count: 1 });
    else if (++h.count > perMinute) throw new HttpError(429, "Too many requests. Wait a minute and try again.");
  }
}
