// Tournament days. A tournament can be played over several days: the host puts each bracket round on
// Day 1, Day 2 and so on (for example rounds 1 and 2 on Day 1, rounds 3 and 4 on Day 2). Day 1 starts
// at the tournament's start time; each later day starts 24 hours after the day before unless the host
// picks its own date and time. A match on a later day only becomes "ready" (the ready notification,
// and the 10-minute no-show wait) once its day starts.
//
// Stored in events.tournament_days as JSON: { per_day?, rounds?, starts? }. Null means the whole
// tournament is played on one day, like before.
//   per_day: rounds per day ("2" = rounds 1-2 on Day 1, 3-4 on Day 2...), for rounds the host didn't place
//   rounds:  { "<round key>": day } rounds the host placed by hand (W1, W2..., L1..., GF1, GF2)
//   starts:  { "<day>": ms } start of Day 2 and later, where the host picked one

import { doubleElimination, singleElimination } from "./playoffs";
import { planRounds, roundKey } from "./playoffweeks";

export const MAX_DAYS = 14;
export const MAX_PER_DAY = 20;
const DAY = 24 * 60 * 60 * 1000;

export interface DaysConfig {
  per_day?: number;
  rounds?: Record<string, number>;
  starts?: Record<string, number>;
}

export interface DayRound {
  key: string;
  label: string;
  bracket: "W" | "L" | "GF";
  matches: number;
  feeds: string[];
  /** One round after the rounds that feed it: round "number" for rounds per day. */
  depth: number;
  /** The day this round would be on without a hand-picked day (from rounds per day, or its feeds). */
  default_day: number;
  day: number;
}

type DaysEvent = {
  kind: string;
  playoff_format: string;
  playoff_reset: number;
  starts_at: number | null;
  started_at: number | null;
  tournament_days?: string | null;
};

export function parseDays(json: string | null | undefined): DaysConfig | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/** The bracket a tournament with this many entries makes (placeholder seeds: the shape is all that matters). */
function shape(e: DaysEvent, teams: number) {
  const seeds = Array.from({ length: Math.max(2, teams) }, (_, i) => i + 1);
  return e.playoff_format === "double" ? doubleElimination(seeds, [], !!e.playoff_reset) : singleElimination(seeds);
}

const validDay = (d: unknown) => Number.isInteger(d) && (d as number) >= 1 && (d as number) <= MAX_DAYS;

/**
 * The tournament's rounds in order, with the day each is played on. A round is never on an earlier
 * day than a round feeding it. With days off (no config), every round is on Day 1.
 */
export function tournamentRounds(e: DaysEvent, teams: number, cfg: DaysConfig | null = parseDays(e.tournament_days)): DayRound[] {
  if (e.kind !== "tournament") return [];
  const perDay = cfg && Number.isInteger(cfg.per_day) && cfg.per_day! >= 1 ? cfg.per_day! : null;
  const picked = cfg?.rounds ?? {};
  const day = new Map<string, number>();
  const defDay = new Map<string, number>();
  return planRounds(shape(e, teams)).map((r) => {
    const minDay = Math.max(1, ...r.feeds.map((f) => day.get(f) ?? 1));
    const minDef = Math.max(1, ...r.feeds.map((f) => defDay.get(f) ?? 1));
    const def = !cfg ? 1 : Math.min(MAX_DAYS, Math.max(perDay ? Math.ceil(r.depth / perDay) : 1, minDef));
    const want = picked[r.key];
    const d = !cfg ? 1 : Math.min(MAX_DAYS, Math.max(validDay(want) ? want : def, minDay));
    day.set(r.key, d);
    defDay.set(r.key, def);
    return { key: r.key, label: r.label, bracket: r.bracket, matches: r.matches, feeds: r.feeds, depth: r.depth, default_day: def, day: d };
  });
}

/**
 * When each day starts (index 0 is Day 1), for days 1 to `count`. Day 1 is the tournament's start
 * time (or when the host pressed Start, if there's no start time); later days are 24 hours after the
 * day before unless the host picked a time. Null entries are days not known yet.
 */
export function dayStarts(e: DaysEvent, count: number, cfg: DaysConfig | null = parseDays(e.tournament_days)): (number | null)[] {
  const out: (number | null)[] = [];
  let prev = e.starts_at ?? e.started_at ?? null;
  for (let d = 1; d <= count; d++) {
    if (d > 1) {
      const picked = Number(cfg?.starts?.[String(d)]);
      prev = Number.isFinite(picked) && picked > 0 ? picked : prev === null ? null : prev + DAY;
    }
    out.push(prev);
  }
  return out;
}

/** The round key of a tournament match: single elimination stores the round number, double elimination a bracket key. */
export const matchRoundKey = (m: { stage: string | null; pkey?: string | null; round: number }) =>
  m.stage === "playoff" && m.pkey ? roundKey(m.pkey) : `W${m.round}`;

/** The day a match is on, or null with days off. */
export function dayOfMatch(rounds: DayRound[], m: { stage: string | null; pkey?: string | null; round: number }) {
  const key = matchRoundKey(m);
  return rounds.find((r) => r.key === key)?.day ?? null;
}

/** What the event page, match page and Host tools show: the days, and the rounds on each. */
export function daysSummary(e: DaysEvent, teams: number) {
  const cfg = parseDays(e.tournament_days);
  const rounds = tournamentRounds(e, teams, cfg ?? {});
  const count = Math.max(1, ...rounds.map((r) => r.day));
  const starts = dayStarts(e, count, cfg);
  return {
    on: !!cfg,
    per_day: cfg?.per_day ?? null,
    // Hand-picked starts of Day 2 and later (the rest follow the day before by 24 hours).
    picked_starts: cfg?.starts ?? {},
    teams,
    rounds: cfg ? rounds : rounds.map((r) => ({ ...r, day: 1, default_day: 1 })),
    // Rounds as they'd fall with days switched on, for the Host tools card before it's saved.
    days: cfg ? starts.map((start, i) => ({ day: i + 1, start })) : [],
  };
}

/**
 * Checks a host's day settings. Returns an error message, or the config to store.
 * body: { per_day?: number|null, rounds?: { key: day }, starts?: { day: ms } }
 */
export function checkDays(e: DaysEvent, teams: number, body: Record<string, unknown>): string | DaysConfig {
  const cfg: DaysConfig = {};
  if (body.per_day !== undefined && body.per_day !== null && body.per_day !== "") {
    const n = Number(body.per_day);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PER_DAY) return `Rounds per day must be a whole number from 1 to ${MAX_PER_DAY}.`;
    cfg.per_day = n;
  }
  const base = tournamentRounds(e, teams, { per_day: cfg.per_day });
  const byKey = new Map(base.map((r) => [r.key, r]));
  const rawRounds = body.rounds && typeof body.rounds === "object" ? (body.rounds as Record<string, unknown>) : {};
  const rounds: Record<string, number> = {};
  for (const [key, v] of Object.entries(rawRounds)) {
    if (!byKey.has(key)) continue; // a round the bracket doesn't have (any more)
    const d = Number(v);
    if (!validDay(d)) return `Pick a day from 1 to ${MAX_DAYS} for ${byKey.get(key)!.label}.`;
    rounds[key] = d;
  }
  // A round can't be on an earlier day than a round its teams come from.
  const chosen = new Map<string, number>();
  for (const r of base) {
    const d = rounds[r.key] ?? Math.max(r.default_day, ...r.feeds.map((f) => chosen.get(f) ?? 1));
    for (const f of r.feeds)
      if (d < chosen.get(f)!)
        return `${r.label} can't be played before ${byKey.get(f)!.label}, because its teams come from that round. Put it on Day ${chosen.get(f)} or later.`;
    chosen.set(r.key, d);
  }
  if (Object.keys(rounds).length) cfg.rounds = rounds;
  const rawStarts = body.starts && typeof body.starts === "object" ? (body.starts as Record<string, unknown>) : {};
  const starts: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawStarts)) {
    if (v === null || v === "" || v === undefined) continue;
    const d = Number(k), t = Number(v);
    if (!Number.isInteger(d) || d < 2 || d > MAX_DAYS) continue;
    if (!Number.isFinite(t) || t <= 0) return `The start of Day ${d} isn't a valid date and time.`;
    starts[String(d)] = t;
  }
  if (Object.keys(starts).length) cfg.starts = starts;
  const count = Math.max(1, ...chosen.values());
  const times = dayStarts(e, count, cfg);
  for (let d = 2; d <= count; d++) {
    const a = times[d - 2], b = times[d - 1];
    if (a !== null && b !== null && b <= a) return `Day ${d} has to start after Day ${d - 1} starts.`;
  }
  return cfg;
}
