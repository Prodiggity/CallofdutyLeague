// When each league week and playoff week starts (Host tools > Week dates).
//
// Week 1 starts on the league's start date, or when the host pressed Start if that was later (or there's
// no start date), so a league can be started early and still begin on the day the host announced. Every
// later week starts 7 days after the week before, unless the host picked its date. A week lasts until the
// next one starts, so moving week 3 back a week (for a holiday, say) gives teams longer for week 2.
//
// Stored in events.week_starts as JSON: { weeks?: { "<week>": ms }, playoffs?: { "<week>": ms } }.
// Before the start, week 1's date is simply events.starts_at. After it, a date the host picks for week 1
// is stored under weeks["1"] too, where it wins over the moment Start was pressed.

const DAY = 24 * 3600_000;
const WEEK = 7 * DAY;
const MAX_AHEAD = 2 * 365 * DAY;

export interface WeekPicks {
  weeks?: Record<string, number>;
  playoffs?: Record<string, number>;
}

export interface WeekDates {
  starts_at: number | null;
  started_at: number | null;
  created_at: number;
  week_starts: string | null;
}

export function parseWeekPicks(json: string | null | undefined): WeekPicks {
  if (!json) return {};
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/** The start of week n, counting from week 1's start: 7 days a week, except where the host picked a later date. */
function startFrom(first: number, picks: Record<string, number> | undefined, n: number) {
  let at = first;
  for (let w = 2; w <= n; w++) {
    const picked = picks?.[String(w)];
    // A picked date that isn't after the week before (week 1 began later than planned) no longer counts.
    at = picked && picked > at ? picked : at + WEEK;
  }
  return at;
}

/** When a league week starts. Before the league starts this is the plan. */
export function leagueWeekStart(e: WeekDates, n: number) {
  const picks = parseWeekPicks(e.week_starts).weeks;
  const first = picks?.["1"] ?? Math.max(e.starts_at ?? 0, e.started_at ?? e.created_at);
  return startFrom(first, picks, n);
}

/** When a playoff week starts, given when playoff week 1 does (see playoffStart in playoffweeks.ts). */
export const playoffWeekStart = (e: Pick<WeekDates, "week_starts">, first: number, n: number) =>
  startFrom(first, parseWeekPicks(e.week_starts).playoffs, n);

/** The league week being played now (0 = week 1 hasn't started yet). */
export function currentWeek(e: WeekDates, now = Date.now()) {
  let week = 0;
  while (leagueWeekStart(e, week + 1) <= now) week++;
  return week;
}

/** Drops dates picked for league weeks the schedule doesn't have (any more). Returns the JSON to store. */
export function prunePicks(json: string | null, lastWeek: number) {
  const picks = parseWeekPicks(json);
  if (picks.weeks) picks.weeks = Object.fromEntries(Object.entries(picks.weeks).filter(([w]) => Number(w) <= lastWeek));
  return storePicks(picks);
}

export function storePicks(p: WeekPicks) {
  const out: WeekPicks = {};
  if (p.weeks && Object.keys(p.weeks).length) out.weeks = p.weeks;
  if (p.playoffs && Object.keys(p.playoffs).length) out.playoffs = p.playoffs;
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

export interface WeekRow {
  week: number;
  /** Null while not known: no start date set and the league hasn't started. */
  start: number | null;
  end: number | null;
  /** The host picked this week's date (otherwise it follows the week before). */
  picked: boolean;
  /** The week is over, so its date can't change. */
  locked: boolean;
}

type ScheduleEvent = WeekDates & { status: string; phase: string | null; playoffs_at: number | null };

/**
 * Every league week and playoff week with its dates. lastWeek is the last league week (planned, before
 * the start), playoffWeeks how many playoff weeks there are.
 */
export function weekSchedule(e: ScheduleEvent, lastWeek: number, playoffWeeks: number, now = Date.now()) {
  const picks = parseWeekPicks(e.week_starts);
  const planning = e.status === "registration";
  // Before the start, week 1 is only known once the host sets a start date that's still to come.
  const known = !planning || (e.starts_at !== null && e.starts_at > now);
  const plan = planning ? { ...e, started_at: null, created_at: 0 } : e;
  const at = (n: number) => {
    if (known) return leagueWeekStart(plan, n);
    // The weeks from the first picked date on are known even when week 1 isn't.
    let t: number | null = null;
    for (let w = 2; w <= n; w++) t = picks.weeks?.[String(w)] ?? (t === null ? null : t + WEEK);
    return t;
  };
  const drawn = e.phase === "playoffs";
  const weeks: WeekRow[] = Array.from({ length: lastWeek }, (_, i) => {
    const end = at(i + 2);
    return { week: i + 1, start: at(i + 1), end, picked: i === 0 ? planning && e.starts_at !== null : !!picks.weeks?.[String(i + 1)], locked: drawn || (!planning && end !== null && end <= now) };
  });
  const leagueEnd = at(lastWeek + 1);
  const first = drawn && e.playoffs_at ? e.playoffs_at : leagueEnd === null ? picks.playoffs?.["1"] ?? null : Math.max(leagueEnd, picks.playoffs?.["1"] ?? 0);
  const playoffs: WeekRow[] = Array.from({ length: playoffWeeks }, (_, i) => {
    const start = first === null ? null : playoffWeekStart(e, first, i + 1);
    const end = first === null ? null : playoffWeekStart(e, first, i + 2);
    return { week: i + 1, start, end, picked: !!picks.playoffs?.[String(i + 1)] && (i > 0 || !drawn), locked: drawn && end !== null && end <= now };
  });
  return { weeks, playoffs };
}

/**
 * Applies the dates a host picked. body: { weeks?: { "<week>": ms | null }, playoffs?: { ... } }, holding only
 * the weeks that change; null puts a week back to 7 days after the one before. Returns an error message, or
 * the event's new starts_at, week_starts and playoffs_at.
 */
export function changeWeekDates<E extends ScheduleEvent>(e: E, lastWeek: number, playoffWeeks: number, body: Record<string, unknown>, now = Date.now()): string | E {
  const picks = parseWeekPicks(e.week_starts);
  const next = { ...e };
  const was = weekSchedule(e, lastWeek, playoffWeeks, now);
  for (const kind of ["weeks", "playoffs"] as const) {
    const changes = body[kind];
    if (!changes || typeof changes !== "object") continue;
    const map = { ...(picks[kind] ?? {}) };
    for (const [key, v] of Object.entries(changes as Record<string, unknown>)) {
      const row = was[kind].find((r) => String(r.week) === key);
      const name = `${kind === "weeks" ? "Week" : "Playoff week"} ${key}`;
      if (!row) return `${name} isn't on the schedule.`;
      if (row.locked) return `${name} is over, so its date can't change.`;
      const auto = v === null || v === "";
      const at = auto ? null : Number(v);
      if (at !== null) {
        if (!Number.isFinite(at) || at <= 0) return `Pick a date and time for ${name.toLowerCase()}.`;
        if (at <= now) return `${name} has to start in the future.`;
        if (at > now + MAX_AHEAD) return `${name} can't start more than 2 years from now.`;
      }
      if (kind === "weeks" && key === "1") {
        if (at === null && e.status !== "registration") return "Pick a date and time for week 1.";
        next.starts_at = at;
        if (e.status !== "registration") map["1"] = at!;
        continue;
      }
      if (kind === "playoffs" && key === "1" && e.phase === "playoffs") {
        if (at === null) return "Pick a date and time for playoff week 1.";
        next.playoffs_at = at;
      }
      if (at === null) delete map[key];
      else map[key] = at;
    }
    picks[kind] = map;
  }
  next.week_starts = storePicks(picks);
  // Weeks stay in order, at least a day each (23 hours when the clocks change). Checked on the picked dates, which would otherwise be skipped.
  const { weeks, playoffs } = weekSchedule(next, lastWeek, playoffWeeks, now);
  for (const [kind, rows] of [["weeks", weeks], ["playoffs", playoffs]] as const)
    for (const r of rows) {
      const picked = picks[kind]?.[String(r.week)];
      const before = rows[r.week - 2]?.start;
      const word = kind === "weeks" ? "Week" : "Playoff week";
      if (r.week > 1 && picked && before && picked < before + DAY - 3600_000 && !r.locked)
        return `${word} ${r.week} has to start at least a day after ${word.toLowerCase()} ${r.week - 1} does. Move it too, or put it back to 7 days after.`;
    }
  const leagueEnd = weeks.length ? weeks[weeks.length - 1].end : null;
  const first = picks.playoffs?.["1"];
  if (e.phase !== "playoffs" && first && leagueEnd && first < leagueEnd)
    return `Playoff week 1 can't start before week ${lastWeek} is over (7 days after it starts). Move it too, or put it back to automatic.`;
  return next;
}
