// How many matches each team plays per league week (Host tools > Matches per week).
//
// A group's rounds are played in order, so "2 a week" means rounds 1 and 2 in week 1, 3 and 4 in
// week 2 and so on. The number of matches never changes, only the weeks they're played in, so more
// matches a week makes league play shorter. After the start the host picks the week the change
// begins; earlier weeks stay as they are, and weeks that are over can't be changed.

const WEEK = 7 * 24 * 3600_000;
export const MAX_MATCHES_PER_WEEK = 10;

interface LeagueMatch {
  id: number;
  round: number;
  week: number | null;
  group_no: number | null;
  status: string;
  report_team_id: number | null;
  noshow_team_id: number | null;
}

const weekOf = (m: Pick<LeagueMatch, "week" | "round">) => m.week ?? m.round;

/** The week a group's round is played in when a league starts. */
export function weekOfRound(round: number, rounds: number, event: { weeks: number | null; matches_per_week: number | null }) {
  if (event.matches_per_week) return Math.ceil(round / event.matches_per_week);
  return event.weeks && event.weeks < rounds ? Math.ceil((round * event.weeks) / rounds) : round;
}

/** Rounds a group plays: everyone once per round robin (an odd group has a team sitting out each round). */
export function roundsFor(teams: number, legs: number) {
  return (teams % 2 ? teams : Math.max(1, teams - 1)) * Math.max(1, legs || 1);
}

/** The league week being played now (0 = week 1 hasn't started yet). */
export function currentWeek(event: { starts_at: number | null; started_at: number | null; created_at: number }, now = Date.now()) {
  const anchor = Math.max(event.starts_at ?? 0, event.started_at ?? event.created_at);
  return now < anchor ? 0 : Math.floor((now - anchor) / WEEK) + 1;
}

/**
 * The weeks a change can begin in: every later week that has matches, and this week too while none
 * of its matches has a result, score report or no-show. (A later week's match played early just
 * moves with its round.)
 */
export function changeableWeeks(matches: LeagueMatch[], current: number) {
  const touched = matches.some((m) => weekOf(m) === current && (m.status === "completed" || m.report_team_id !== null || m.noshow_team_id !== null));
  return [...new Set(matches.map(weekOf))].filter((w) => (touched ? w > current : w >= current)).sort((a, b) => a - b);
}

/** Moves the rounds from week `from` on so each team plays `perWeek` a week. Returns only the matches whose week changes. */
export function repack<T extends LeagueMatch>(matches: T[], perWeek: number, from: number) {
  const moved: { match: T; week: number }[] = [];
  for (const group of new Set(matches.map((m) => m.group_no))) {
    const later = matches.filter((m) => m.group_no === group && weekOf(m) >= from);
    const rounds = [...new Set(later.map((m) => m.round))].sort((a, b) => a - b);
    for (const match of later) {
      const week = from + Math.floor(rounds.indexOf(match.round) / perWeek);
      if (week !== weekOf(match)) moved.push({ match, week });
    }
  }
  return moved;
}

/** The most matches any team plays in one of the weeks from `from` on (what "matches per week" is now). */
export function busiest(matches: LeagueMatch[], from: number) {
  const rounds = new Map<string, Set<number>>();
  for (const m of matches) {
    if (weekOf(m) < from) continue;
    const key = `${m.group_no}:${weekOf(m)}`;
    rounds.set(key, (rounds.get(key) ?? new Set()).add(m.round));
  }
  return Math.max(1, ...[...rounds.values()].map((s) => s.size));
}

interface PairMatch extends LeagueMatch {
  slot: number;
  team1_id: number | null;
  team2_id: number | null;
}

const hasResult = (m: LeagueMatch & { forfeit_team_id?: number | null; stats_status?: string | null }) =>
  m.status === "completed" || m.report_team_id !== null || m.noshow_team_id !== null || !!m.forfeit_team_id || !!m.stats_status;

/**
 * What changing how often teams play each other (from `was` to `now` times) does to a league that has
 * started. More: each group's first round robin is repeated after its last round, swapping who is listed
 * first every other time, and the new rounds fill later weeks at `perWeek` a week. Fewer: the last round
 * robins come off; `played` counts matches in them that already have a result or report.
 */
export function changeLegs<T extends PairMatch>(matches: T[], was: number, now: number, perWeek: number, current: number) {
  const added: { round: number; slot: number; group_no: number | null; week: number; team1_id: number | null; team2_id: number | null }[] = [];
  const removed: T[] = [];
  const nextSlot = new Map<number, number>();
  for (const m of matches) nextSlot.set(m.round, Math.max(nextSlot.get(m.round) ?? 0, m.slot + 1));
  for (const group of new Set(matches.map((m) => m.group_no))) {
    const mine = matches.filter((m) => m.group_no === group);
    const perLeg = Math.max(...mine.map((m) => m.round)) / was;
    removed.push(...mine.filter((m) => m.round > perLeg * now));
    // Carry on in the group's last week if it's still to come and has room, else in the week after.
    let week = Math.max(...mine.map(weekOf));
    let inWeek = new Set(mine.filter((m) => weekOf(m) === week).map((m) => m.round)).size;
    if (week <= current) [week, inWeek] = [current, perWeek];
    for (let round = perLeg * was + 1; round <= perLeg * now; round++) {
      if (inWeek >= perWeek) [week, inWeek] = [week + 1, 0];
      inWeek++;
      const swap = Math.floor((round - 1) / perLeg) % 2 === 1;
      for (const m of mine.filter((x) => x.round === ((round - 1) % perLeg) + 1)) {
        const slot = nextSlot.get(round) ?? 0;
        nextSlot.set(round, slot + 1);
        added.push({ round, slot, group_no: group, week, team1_id: swap ? m.team2_id : m.team1_id, team2_id: swap ? m.team1_id : m.team2_id });
      }
    }
  }
  return { added, removed, played: removed.filter(hasResult).length };
}
