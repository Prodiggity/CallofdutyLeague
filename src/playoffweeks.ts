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

/** A round of a bracket plan: its matches that are really played, the rounds feeding it, and its depth. */
export interface PlanRound {
  key: string;
  label: string;
  bracket: "W" | "L" | "GF";
  matches: number;
  /** The real rounds (not bye-only) whose results decide who plays in this round. */
  feeds: string[];
  /** One round after the rounds that feed it (the grand final reset shares the grand final's). */
  depth: number;
}

/**
 * The rounds of a bracket plan in order. Rounds made only of byes are left out (nobody plays them),
 * and feeds skip over them to the real rounds behind them. Used for league playoff weeks and for
 * tournament days (tournamentdays.ts).
 */
export function planRounds(plan: PlanMatch[]): PlanRound[] {
  const sim: PMatch[] = plan.map((p, i) => ({
    id: i, pkey: p.pkey, team1_id: "team" in p.a ? p.a.team : null, team2_id: "team" in p.b ? p.b.team : null,
    team1_src: srcToText(p.a), team2_src: srcToText(p.b), winner_id: null, is_bye: 0, status: "pending", round: i,
  }));
  resolvePlayoffs(sim); // byes that are known from the start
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
  const def = new Map<string, number>(); // depth; for rounds made only of byes, the depth of what feeds them
  const out: PlanRound[] = [];
  for (const key of order) {
    const r = info.get(key)!;
    const feeds = [...r.feeds];
    const minDef = Math.max(0, ...feeds.map((f) => def.get(f) ?? 0));
    if (!r.played) {
      def.set(key, minDef);
      continue;
    }
    // The grand final reset is played with the grand final.
    const d = key === "GF2" ? Math.max(1, minDef) : minDef + 1;
    def.set(key, d);
    const realFeeds = new Set<string>();
    const walk = (f: string) => (info.get(f)!.played ? realFeeds.add(f) : info.get(f)!.feeds.forEach(walk));
    feeds.forEach(walk);
    out.push({ key, label: r.label, bracket: r.bracket, matches: r.played, feeds: [...realFeeds], depth: d });
  }
  return out;
}

/**
 * The playoff rounds in order, with the week each is played in. Rounds made only of byes are left
 * out (nobody plays them). Stored weeks that break the order (a round before a round feeding it)
 * are moved up to the earliest week allowed.
 */
export function playoffRounds(e: PlayoffSettings & { playoff_weeks?: string | null }, override?: Record<string, number>): PlayoffRound[] {
  const plan = shape(e);
  if (!plan) return [];
  const stored = override ?? parseWeeks(e.playoff_weeks);
  const week = new Map<string, number>();
  return planRounds(plan).map((r) => {
    const minWeek = Math.max(0, ...r.feeds.map((f) => week.get(f) ?? 0));
    const want = Number(stored[r.key]);
    const w = Number.isInteger(want) && want >= 1 && want <= MAX_PLAYOFF_WEEKS ? Math.max(want, minWeek, 1) : Math.max(r.depth, minWeek, 1);
    week.set(r.key, w);
    return { key: r.key, label: r.label, bracket: r.bracket, matches: r.matches, feeds: r.feeds, default_week: r.depth, week: w };
  });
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
  e: { kind: string; status: string; starts_at: number | null; started_at: number | null; created_at: number; playoffs_at?: number | null },
  lastWeek: number,
) {
  if (e.kind !== "league") return null;
  if (e.playoffs_at) return e.playoffs_at;
  if (e.status === "registration" || !lastWeek) return null;
  const anchor = Math.max(e.starts_at ?? 0, e.started_at ?? e.created_at);
  return anchor + lastWeek * WEEK;
}

export { DAY as PLAYOFF_DAY, WEEK as PLAYOFF_WEEK };
