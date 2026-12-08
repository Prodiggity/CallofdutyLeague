// League playoff weeks. Playoffs get their own weeks (Playoff week 1, 2, ...) after league play.
// Each bracket round (Winners Round 1, Losers Round 2, Grand Final, ...) is played in one playoff
// week. By default every round gets its own week, the week after the rounds that feed it. The host
// can put several rounds in the same week (for example rounds 1 and 2 both in week 1), but never a
// round before a round that feeds it.

import { doubleElimination, resolvePlayoffs, singleElimination, srcToText } from "./playoffs";
import type { PlanMatch, PMatch } from "./playoffs";

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
export const MAX_PLAYOFF_WEEKS = 30;

type PlayoffSettings = {
  kind: string;
  groups: number;
  playoff_format: "none" | "single" | "double";
  playoff_wb_per_group: number;
  playoff_lb_per_group: number;
  playoff_reset: number;
};

export interface PlayoffRound {
  key: string; // W1, L2, GF1 ...
  label: string; // "Winners Round 1", "Losers Final", "Grand Final" ...
  bracket: "W" | "L" | "GF";
  matches: number; // matches that are actually played (byes left out)
  feeds: string[]; // rounds whose results decide who plays in this round
  default_week: number;
  week: number;
}

/** The round a playoff match belongs to: "W2-3" -> "W2", "GF1" -> "GF1". */
export const roundKey = (pkey: string) => pkey.split("-")[0];

/** The bracket the league's settings make, with placeholder seeds (the shape doesn't depend on who's in it). */
function shape(e: PlayoffSettings): PlanMatch[] | null {
  if (e.kind !== "league" || e.playoff_format === "none") return null;
  const groups = Math.max(1, e.groups || 1);
  const wb = groups * e.playoff_wb_per_group;
  if (wb < 1) return null;
  const seeds = Array.from({ length: wb }, (_, i) => i + 1);
  if (e.playoff_format === "single") return singleElimination(seeds);
  const lb = Array.from({ length: groups * e.playoff_lb_per_group }, (_, i) => wb + i + 1);
  return doubleElimination(seeds, lb, !!e.playoff_reset);
}

function parseWeeks(json: string | null | undefined): Record<string, number> {
  if (!json) return {};
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * The playoff rounds in order, with the week each is played in. Rounds made only of byes are left
 * out (nobody plays them). Stored weeks that break the order (a round before a round feeding it)
 * are moved up to the earliest week allowed.
 */
export function playoffRounds(e: PlayoffSettings & { playoff_weeks?: string | null }, override?: Record<string, number>): PlayoffRound[] {
  const plan = shape(e);
  if (!plan) return [];
  const sim: PMatch[] = plan.map((p, i) => ({
    id: i, pkey: p.pkey, team1_id: "team" in p.a ? p.a.team : null, team2_id: "team" in p.b ? p.b.team : null,
    team1_src: srcToText(p.a), team2_src: srcToText(p.b), winner_id: null, is_bye: 0, status: "pending", round: i,
  }));
  resolvePlayoffs(sim); // byes that are known from the start
  const stored = override ?? parseWeeks(e.playoff_weeks);
  const order: string[] = [];
  const info = new Map<string, { label: string; bracket: PlanMatch["bracket"]; played: number; feeds: Set<string> }>();
  plan.forEach((p, i) => {
    const key = roundKey(p.pkey);
    if (!info.has(key)) {
      order.push(key);
      info.set(key, { label: p.label, bracket: p.bracket, played: 0, feeds: new Set() });
    }
    const r = info.get(key)!;
    if (!sim[i].is_bye) r.played++;
    for (const s of [p.a, p.b]) {
      const from = "winner" in s ? s.winner : "loser" in s ? s.loser : "reset" in s ? s.reset : null;
      if (from) r.feeds.add(roundKey(from));
    }
  });
  const def = new Map<string, number>(); // default week; 0 for rounds made only of byes
  const week = new Map<string, number>();
  const out: PlayoffRound[] = [];
  for (const key of order) {
    const r = info.get(key)!;
    const feeds = [...r.feeds];
    const minDef = Math.max(0, ...feeds.map((f) => def.get(f) ?? 0));
    const minWeek = Math.max(0, ...feeds.map((f) => week.get(f) ?? 0));
    if (!r.played) {
      def.set(key, minDef);
      week.set(key, minWeek);
      continue;
    }
    // The grand final reset is played the same week as the grand final.
    const d = key === "GF2" ? Math.max(1, minDef) : minDef + 1;
    const want = Number(stored[key]);
    const w = Number.isInteger(want) && want >= 1 && want <= MAX_PLAYOFF_WEEKS ? Math.max(want, minWeek, 1) : Math.max(d, minWeek, 1);
    def.set(key, d);
    week.set(key, w);
    // Feeds shown to the host skip over bye-only rounds to the real rounds behind them.
    const realFeeds = new Set<string>();
    const walk = (f: string) => (info.get(f)!.played ? realFeeds.add(f) : info.get(f)!.feeds.forEach(walk));
    feeds.forEach(walk);
    out.push({ key, label: r.label, bracket: r.bracket, matches: r.played, feeds: [...realFeeds], default_week: d, week: w });
  }
  return out;
}

/** Checks weeks a host picked. Returns an error message, or null if they're fine. */
export function checkPlayoffWeeks(e: PlayoffSettings, picked: Record<string, unknown>): string | null {
  const rounds = playoffRounds(e, {});
  const byKey = new Map(rounds.map((r) => [r.key, r]));
  const chosen = new Map<string, number>();
  for (const r of rounds) {
    const w = Number(picked[r.key] ?? r.default_week);
    if (!Number.isInteger(w) || w < 1 || w > MAX_PLAYOFF_WEEKS) return `Pick a playoff week from 1 to ${MAX_PLAYOFF_WEEKS} for ${r.label}.`;
    chosen.set(r.key, w);
  }
  for (const r of rounds)
    for (const f of r.feeds)
      if (chosen.get(r.key)! < chosen.get(f)!)
        return `${r.label} can't be played before ${byKey.get(f)!.label}, because its teams come from that round. Put it in playoff week ${chosen.get(f)} or later.`;
  return null;
}

/** Week of each playoff match key, for when the bracket is drawn or the host changes the weeks. */
export function weekOfMatch(rounds: PlayoffRound[], pkey: string): number | null {
  const key = roundKey(pkey);
  return rounds.find((r) => r.key === key)?.week ?? null;
}

/**
 * When playoff week 1 starts. Once the bracket is drawn it's stored (events.playoffs_at). Before
 * that it's the planned end of league play: the end of the last league week. lastWeek is the
 * highest week of the league-play matches. Null when the league hasn't started.
 */
export function playoffStart(
  e: LeagueClock & { kind: string; status: string; playoffs_at?: number | null },
  lastWeek: number,
) {
  if (e.kind !== "league") return null;
  if (e.playoffs_at) return e.playoffs_at;
  if (e.status === "registration" || !lastWeek) return null;
  // The end of the last league week, after any minor weeks.
  return leagueWeekStart(e, lastWeek + 1);
}

// ---- Minor weeks ----
// A league can pause for a "minor week" after any league week, so a minor tournament is played
// between two league weeks (Richard, 2026-12-08). events.minor_weeks lists the weeks that are
// followed by one, e.g. [3]: week 1, 2, 3, minor week, week 4 ... Every later week (and the
// playoffs) starts 7 days later for each minor week before it.

export type LeagueClock = { starts_at: number | null; started_at: number | null; created_at: number; minor_weeks?: string | null };
export const MAX_MINOR_WEEKS = 10;

/** The weeks followed by a minor week, in order. */
export function minorWeeksOf(e: { minor_weeks?: string | null }): number[] {
  try {
    const list = JSON.parse(e.minor_weeks || "[]");
    return Array.isArray(list) ? [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b) : [];
  } catch {
    return [];
  }
}

/** When league week 1 starts: the later of the start date and when the host pressed Start. */
export function leagueAnchor(e: LeagueClock) {
  return Math.max(e.starts_at ?? 0, e.started_at ?? e.created_at);
}

/** When a league week starts, after the minor weeks before it. */
export function leagueWeekStart(e: LeagueClock, week: number) {
  const breaks = minorWeeksOf(e).filter((b) => b < week).length;
  return leagueAnchor(e) + (week - 1 + breaks) * WEEK;
}

/** The minor week that follows league week `after`: it starts when that week ends. */
export function minorWeekWindow(e: LeagueClock, after: number) {
  const start = leagueWeekStart(e, after) + WEEK;
  return { start, end: start + WEEK };
}

export { DAY as PLAYOFF_DAY, WEEK as PLAYOFF_WEEK };
