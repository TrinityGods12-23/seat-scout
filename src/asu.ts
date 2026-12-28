// Talks to the public endpoint behind ASU's own class search page.
// It is not a documented API, so every field is checked before it is trusted.

export interface Section {
  term: string;
  nbr: string;
  course: string;
  title: string;
  kind: string;
  instructor: string;
  when: string;
  where: string;
  dates: string;
  open: number;
  cap: number;
  /** ASU holds some of the seats for particular groups of students. */
  reserved: boolean;
  /** How many of the open seats are held that way. */
  held: number;
  cancelled: boolean;
  /** When registration for this section ends (ms), or null if ASU gives no date. */
  closesAt: number | null;
}

/** Which seats someone wants to hear about. */
export const WANTS = ["any", "general", "reserved"] as const;
export type Want = (typeof WANTS)[number];

/**
 * True when seats of the wanted kind went from none to some. With "any", that is either kind, so someone
 * still hears about an unreserved seat in a class where only reserved ones were open.
 * If a class stops reserving seats, everyone watching it simply hears about any seat.
 */
export function newlyOpen(before: Section, now: Section, want: Want): boolean {
  const kinds = (s: Section): number[] => {
    // Setting some already open seats aside for a group isn't an opening.
    if (want === "any") return before.reserved ? [s.open - s.held, s.held] : [s.open];
    return [!s.reserved ? s.open : want === "reserved" ? s.held : s.open - s.held];
  };
  const old = kinds(before);
  return kinds(now).some((n, i) => old[i] === 0 && n > 0);
}

export interface Term {
  value: string;
  label: string;
}

/**
 * failed: ASU was slow, down or unreadable. limited: it asked for fewer requests. refused: it turned us away.
 * paused: we didn't ask, because of an earlier answer. None of these says anything about a class's seats.
 */
export type Trouble = "failed" | "limited" | "refused" | "paused";

export class AsuError extends Error {
  trouble: Trouble;
  /** How long ASU asked us to wait, in ms. */
  retryAfter: number;
  constructor(message: string, trouble: Trouble = "failed", retryAfter = 0) {
    super(message);
    this.trouble = trouble;
    this.retryAfter = retryAfter;
  }
}

/** Retry-After is either a number of seconds or a date. */
export function readRetryAfter(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  const ms = /^\s*\d+\s*$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** What an unsuccessful answer means. A redirect is a refusal too: it leads to a sign-in page, not to seat counts. */
export function troubleOf(status: number, retryAfter: number): Trouble {
  if (status === 429 || (status >= 500 && retryAfter > 0)) return "limited";
  return status === 401 || status === 403 || (status >= 300 && status < 400) ? "refused" : "failed";
}

const MINUTE = 60_000;

/**
 * How long to leave ASU alone after it limits or refuses us, given how many times in a row that has happened.
 * It is never shorter than ASU asked for. Refusals that keep coming end at one try a day.
 * `scale` is below 1 only in the end-to-end test.
 */
export function pauseFor(error: AsuError, before: number, scale = 1, random = Math.random()): number {
  const own = error.trouble === "refused"
    ? Math.min(5 * MINUTE * 2 ** before, 24 * 60 * MINUTE)
    : Math.min(MINUTE * 2 ** before, 60 * MINUTE);
  return Math.round(Math.max(own * scale, error.retryAfter) * (1 + random / 10));
}

export type Query = { nbr: string } | { subject: string; number: string };

/** Accepts "12440", "CSE 110", "cse110". Returns null for anything else. */
export function parseQuery(input: string): Query | null {
  const text = input.trim().toUpperCase();
  if (/^\d{5}$/.test(text)) return { nbr: text };
  const course = /^([A-Z]{2,4})[\s-]*(\d{3}[A-Z]?)$/.exec(text);
  return course ? { subject: course[1], number: course[2] } : null;
}

export function searchPath(term: string, query: Query): string {
  const params = new URLSearchParams({
    refine: "Y",
    campusOrOnlineSelection: "A",
    honors: "F",
    promod: "F",
    searchType: "all",
    term,
  });
  if ("nbr" in query) params.set("keywords", query.nbr);
  else {
    params.set("subject", query.subject);
    params.set("catalogNbr", query.number);
  }
  return `/classes?${params}`;
}

/**
 * The page on ASU's site that shows one section. It must not carry `refine`: ASU's page
 * adds that itself, and a second copy makes its search fail and the page go blank.
 */
export function asuLink(term: string, nbr: string): string {
  const params = new URLSearchParams({
    campusOrOnlineSelection: "A",
    honors: "F",
    keywords: nbr,
    promod: "F",
    searchType: "all",
    term,
  });
  return `https://catalog.apps.asu.edu/catalog/classes/classlist?${params}`;
}

async function get(base: string, path: string): Promise<any> {
  let res: Response;
  try {
    res = await fetch(base + path, {
      // ASU's page sends exactly this header for visitors who are not signed in.
      headers: { Authorization: "Bearer null", Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AsuError("ASU class search did not respond");
  }
  if (!res.ok) {
    await res.body?.cancel();
    const wait = readRetryAfter(res.headers.get("Retry-After"));
    throw new AsuError(`ASU class search answered ${res.status}`, troubleOf(res.status, wait), wait);
  }
  try {
    return await res.json();
  } catch {
    throw new AsuError("ASU class search sent something unreadable");
  }
}

/** ASU puts "&nbsp;" in blank cells. */
const str = (v: unknown): string => (typeof v === "string" ? v.replaceAll("&nbsp;", " ").replaceAll("&amp;", "&").trim() : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : []);

/** "2027-01-17 00:00:00.0" is a day in Arizona (UTC-7 all year). Returns the end of that day. */
export function endOfDay(value: unknown): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(str(value));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3] + 1, 7) : null;
}

/**
 * Open seats that ASU holds for particular students. Each group has its own size and count. Groups that ASU
 * has closed stay listed with a size of 1 and more students than that, so they add nothing here.
 */
function heldSeats(groups: unknown, open: number): number {
  if (!Array.isArray(groups)) return 0;
  const free = groups.map((g) => Number(g?.ENRL_CAP) - Number(g?.ENRL_TOT)).filter((n) => n > 0);
  return Math.min(open, free.reduce((a, b) => a + b, 0));
}

/** Returns null when a row lacks a usable live seat count, so it can never look "full" or "open". */
export function toSection(row: any): Section | null {
  const c = row?.CLAS;
  const cap = row?.seatInfo?.ENRL_CAP;
  const taken = row?.seatInfo?.ENRL_TOT;
  if (!c || !/^\d{5}$/.test(str(c.CLASSNBR)) || !Number.isFinite(cap) || !Number.isFinite(taken)) return null;

  const days = list(row.DAYLIST);
  const starts = list(c.STARTTIMES);
  const ends = list(c.ENDTIMES);
  const when = days
    .map((d, i) => [d, starts[i] && ends[i] ? `${starts[i]} to ${ends[i]}` : ""].filter(Boolean).join(" "))
    .filter(Boolean);
  const places = Array.isArray(row.LOCATIONBUILDING) ? row.LOCATIONBUILDING.map((b: any) => str(b?.NAME)) : [];
  const dates = Array.isArray(c.MEETINGDATES) ? list(c.MEETINGDATES[0]) : [];
  const cancelled = str(c.CLASSSTAT) !== "" && str(c.CLASSSTAT) !== "A";

  const open = cancelled ? 0 : Math.max(0, cap - taken);
  const reserved = c.HASACTIVERESERVEDSEATS === "Y";

  return {
    term: str(c.STRM),
    nbr: str(c.CLASSNBR),
    course: `${str(c.SUBJECT)} ${str(c.CATALOGNBR)}`,
    title: str(c.COURSETITLELONG) || str(c.TITLE),
    kind: str(c.DESCR2),
    instructor: list(c.INSTRUCTORSLIST).filter(Boolean).join(", "),
    when: [...new Set(when)].join("; "),
    where: [...new Set(places.filter(Boolean))].join("; "),
    dates: dates.length === 2 ? `${dates[0]} to ${dates[1]}` : "",
    open,
    cap,
    reserved,
    held: reserved ? heldSeats(row.reservedSeatsInfo, open) : 0,
    cancelled,
    closesAt: endOfDay(c.ENROLLDEADLINE) ?? endOfDay(c.ENDDATE),
  };
}

export async function search(base: string, term: string, query: Query) {
  const data = await get(base, searchPath(term, query));
  if (!Array.isArray(data?.classes)) throw new AsuError("ASU class search changed its format");
  const sections = (data.classes as any[]).map(toSection).filter((s): s is Section => s !== null);
  if (data.classes.length && !sections.length) throw new AsuError("ASU class search changed its format");
  return { sections, total: Number(data.total?.value) || sections.length };
}

/** Live reading for one section, or null if ASU does not list it. */
export async function readSection(base: string, term: string, nbr: string): Promise<Section | null> {
  const { sections } = await search(base, term, { nbr });
  return sections.find((s) => s.nbr === nbr && s.term === term) ?? null;
}

/** The current term and every later one ASU has published, soonest first. */
export async function openTerms(base: string): Promise<Term[]> {
  const data = await get(base, "/terms");
  const current = str(data?.currentTerm?.[0]?.value);
  if (!current || !Array.isArray(data?.fullList)) throw new AsuError("ASU class search changed its format");
  return (data.fullList as any[])
    .map((t) => ({ value: str(t?.value), label: str(t?.label) }))
    .filter((t) => /^\d{4}$/.test(t.value) && t.label && t.value >= current)
    .sort((a, b) => a.value.localeCompare(b.value));
}
