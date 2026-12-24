import { can } from "./perms";
import { checkVisibility, seenBySql, seesAllEvents } from "./visibility";
import { parseDiscordInvite } from "./discordinvite";
import { parseSlug } from "./eventlink";
import { Hono } from "hono";
import type { Context } from "hono";
import { isAdult } from "./age";
import { REQUIRE_ACTIVISION_ID, bannedMessage, isBanned, requireUser, verificationProblem } from "./auth";
import { expireNoShows, pickWindow, playWindow } from "./schedule";
import { MAX_MATCHES_PER_WEEK, busiest, changeLegs, changeableWeeks, repack, roundsFor, weekOfRound } from "./matchesperweek";
import { CHECKIN_WINDOWS, checkinForStart, checkinState, checkinWindow, dropUnchecked } from "./checkin";
import { alertSummary, eventAlert, teamAlert } from "./discord";
import { clearStats } from "./stats";
import type { AppEnv, User } from "./types";
import { fail, readJson } from "./util";
import { dependents, doubleElimination, finalMatch, resolvePlayoffs, singleElimination, srcToText } from "./playoffs";
import type { PMatch, PlanMatch, SeedInfo } from "./playoffs";
import { checkPlayoffWeeks, playoffRounds, playoffStart, weekOfMatch } from "./playoffweeks";
import type { PlayoffRound } from "./playoffweeks";
import { changeWeekDates, currentWeek, parseWeekPicks, prunePicks, storePicks, weekSchedule } from "./weekdates";
import { checkDays, dayOfMatch, dayStarts, daysSummary, parseDays, tournamentRounds } from "./tournamentdays";
import { GAME_MODES } from "./rules";
import { vetoSummary } from "./veto";
import { listAnnouncements } from "./announcements";
import { seriesForDivisions, seriesForNewEvent, seriesInfo } from "./series";
import { checkDivisions, divisionName, divisionsOf, otherDivisions, renameDivision } from "./divisions";
import { placements } from "./profiles";
import { checkLater, checkMany, matchPlayerIds } from "./achievements";

// Leagues: teams are split into one or more groups; every team plays every other team in its group
// once, ranked in a standings table per group. A league can end with playoffs (single or double
// elimination) that start automatically once every group match has a result.
// Tournaments: single-elimination bracket; byes are given out when the team count isn't 2, 4, 8, 16...

const EVENT_NAME_RE = /^[A-Za-z0-9 _.'#&!:()-]{3,60}$/;
const BEST_OF = { league: [5, 7], tournament: [1, 3, 5, 7] } as const;
const DEFAULT_BEST_OF = { league: 5, tournament: 3 } as const;
const FINAL_BEST_OF = [5, 7];
const MAX_GROUPS = 64;
const MAX_WEEKS = 104;
const MAX_ROUND_ROBINS = 4;
const MAX_LEAGUE_MATCHES = 3000;
const PLAYOFF_ROUND_BASE = 1000; // playoff matches are stored after every group round
// No upper limit: the host sets whatever team count they want. (Older leagues may have
// max_teams = 0, which means no limit.)
export const LIMITS: Record<"league" | "tournament", { min: number; max: number | null }> = {
  league: { min: 2, max: null },
  tournament: { min: 2, max: null },
} as const;

type Kind = "league" | "tournament";
type Status = "registration" | "in_progress" | "completed";

export interface EventRow {
  id: number;
  kind: Kind;
  name: string;
  logo_at: number | null;
  game: string;
  /** The host's series this event is a season of (null for stand-alone events), and its season number. */
  series_id: number | null;
  series_season: number | null;
  /** Minor tournaments: the league (season) this tournament is part of, and whether only its teams may enter. */
  parent_event_id: number | null;
  league_teams_only: number;
  /** Leagues: 'points' (15/10/5/0 per match) or 'wins' (the original table), and whether seeding minors give bonus points. */
  scoring: "wins" | "points";
  minor_bonus: number;
  /** Minors: counts for playoff seeding (league teams entered automatically, bonus points). */
  minor_seeding: number;
  /** Leagues: how many times teams in a group play each other (1 to 4). */
  round_robins: number;
  /** Leagues: 'random' groups drawn at the start, or 'manual' groups the host picks on the Teams tab (event_teams.group_no). */
  group_mode: "random" | "manual";
  /** Leagues: sign-ups wait as "Pending" until the host or an event admin approves them (event_signup_requests). */
  signup_approval: number;
  /** "Casters allowed": the teams can ask for a caster for their matches (see casts.ts). */
  casters_allowed: number;
  /** "18+ only": every player who plays (league active roster, tournament picks) must be 18 or over. */
  adults_only: number;
  /** 'public' or 'private' (left out of public lists), and when a private event goes public by itself. */
  visibility: string;
  public_at: number | null;
  /** The host's own Discord server invite (https://discord.gg/<code>), shown as "Join Discord". */
  discord_invite: string | null;
  /** Custom share link name (crownedarena.com/<slug>), or null. */
  slug: string | null;
  /** Skill divisions: the host's name for this one, and the id shared by the events created together (divisions.ts). */
  division: string | null;
  division_set: string | null;
  description: string;
  max_teams: number;
  best_of: number;
  starts_at: number | null;
  started_at: number | null;
  status: Status;
  organizer_id: number;
  champion_id: number | null;
  created_at: number;
  groups: number;
  weeks: number | null;
  /** Leagues: matches each team plays per week, set in Host tools (matchesperweek.ts). Null = `weeks` decides, or one a week. */
  matches_per_week: number | null;
  playoff_format: "none" | "single" | "double";
  playoff_wb_per_group: number;
  playoff_lb_per_group: number;
  playoff_reset: number;
  phase: "group" | "playoffs" | null;
  final_best_of: number | null;
  game_mode: string | null; // tournaments: 'hardpoint', 'snd' or 'all' (old events may be 'hijack') (CDL mode order); leagues: null
  team_size: number; // players per side: 4 (leagues always), or 3, 2 or 1 for tournaments
  checkin_minutes: number; // tournaments: check-in opens this many minutes before starts_at (0 = no check-in)
  checkin_opened_at: number | null;
  checkin_reminded_at: number | null;
  checkin_closed_at: number | null;
  discord_webhook: string | null; // the host's Discord channel webhook ("id/token"); never sent to browsers
  discord_routes: string | null; // where each type of Discord alert goes (JSON, src/discord.ts); host only
  /** League playoffs: the playoff week of each bracket round (JSON, see playoffweeks.ts), and when playoff week 1 starts (set when the bracket is drawn). */
  playoff_weeks: string | null;
  playoffs_at: number | null;
  /** Leagues: week start dates the host picked (JSON, see weekdates.ts). Null = every week is 7 days. */
  week_starts: string | null;
  /** Tournaments played over several days: the day of each bracket round (JSON, see tournamentdays.ts). Null = one day. */
  tournament_days: string | null;
}

export interface MatchRow {
  id: number;
  event_id: number;
  round: number;
  slot: number;
  team1_id: number | null;
  team2_id: number | null;
  score1: number | null;
  score2: number | null;
  winner_id: number | null;
  is_bye: number;
  status: "pending" | "completed";
  report_team_id: number | null;
  report_score1: number | null;
  report_score2: number | null;
  report_at: number | null;
  counter_score1: number | null;
  counter_score2: number | null;
  disputed: number;
  stage: "group" | "playoff" | null;
  group_no: number | null;
  week: number | null;
  pkey: string | null;
  bracket: "W" | "L" | "GF" | null;
  bround: number | null;
  label: string | null;
  team1_src: string | null;
  team2_src: string | null;
  team_a_id: number | null;
  ab_how: string | null;
  veto: string | null;
  map_scores: string | null;
  report_maps: string | null;
  counter_maps: string | null;
  ready_at: number | null;
  sched_at: number | null;
  sched_prop_at: number | null;
  sched_prop_team: number | null;
  noshow_team_id: number | null;
  noshow_at: number | null;
  noshow_deadline: number | null;
  noshow_disputed: number;
  forfeit_team_id: number | null;
}

export const events = new Hono<AppEnv>();

// ---- Permissions ----
// Admins (users.is_admin) can host events, manage any event, and allow other players to host
// from the Admin page, separately for leagues (users.can_host_leagues) and tournaments
// (users.can_host_tournaments). Hosts can create that kind of event and run the ones they created.

/** Admins, and players an admin has marked as hosts, can create events. */
function canCreate(user: User | null, kind: Kind) {
  return !!user && (user.is_admin || (kind === "league" ? user.can_host_leagues : user.can_host_tournaments));
}

/** The host (organizer) or a site admin: can delete the event and choose its event admins. */
function isOwner(user: User | null, event: EventRow) {
  return !!user && (event.organizer_id === user.id || can(user, "events"));
}

export async function isEventAdmin(c: Context<AppEnv>, user: User | null, event: EventRow) {
  if (!user) return false;
  const r = await c.env.DB.prepare("SELECT 1 AS x FROM event_admins WHERE event_id = ? AND user_id = ?").bind(event.id, user.id).first();
  return !!r;
}

/**
 * Host, site admin, or one of this event's admins: can start it, remove teams and set or settle scores.
 * A banned host or event admin can't run the event while the ban lasts (site admins still can).
 */
export async function canManage(c: Context<AppEnv>, user: User | null, event: EventRow) {
  if (user && !user.is_admin && isBanned(user.banned_until)) return false;
  return isOwner(user, event) || (await isEventAdmin(c, user, event));
}

// ---- Helpers ----

function idParam(c: Context<AppEnv>, name: string): number | null {
  const n = Number(c.req.param(name));
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function getEvent(c: Context<AppEnv>, id: number | null) {
  if (!id) return null;
  return c.env.DB.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<EventRow>();
}

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const r = new Uint32Array(1);
    crypto.getRandomValues(r);
    const j = r[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Standard bracket order so the top seeds meet as late as possible: [1, 8, 4, 5, 2, 7, 3, 6] for 8. */
function bracketOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const n = order.length * 2;
    order = order.flatMap((s) => [s, n + 1 - s]);
  }
  return order;
}

interface NewMatch {
  round: number;
  slot: number;
  team1: number | null;
  team2: number | null;
  winner: number | null;
  is_bye: boolean;
}

/** Every team plays every other team once ("circle method"). Rounds are match weeks. */
export function leagueSchedule(teamIds: number[]): NewMatch[] {
  const list: (number | null)[] = [...teamIds];
  if (list.length % 2) list.push(null); // odd number of teams: one sits out each week
  const n = list.length;
  const out: NewMatch[] = [];
  for (let round = 1; round < n; round++) {
    let slot = 0;
    for (let i = 0; i < n / 2; i++) {
      const a = list[i];
      const b = list[n - 1 - i];
      if (a !== null && b !== null) {
        // Alternate who is listed first so no team is always "home".
        const [t1, t2] = round % 2 ? [a, b] : [b, a];
        out.push({ round, slot: slot++, team1: t1, team2: t2, winner: null, is_bye: false });
      }
    }
    // Keep the first team fixed and rotate everyone else one place.
    list.splice(1, 0, list.pop()!);
  }
  return out;
}

/** Single-elimination bracket. teamIds must already be in seed order (best seed first). */
export function tournamentBracket(teamIds: number[]): NewMatch[] {
  let size = 2;
  while (size < teamIds.length) size *= 2;
  const rounds = Math.log2(size);
  const order = bracketOrder(size);
  const out: NewMatch[] = [];
  for (let round = 1; round <= rounds; round++) {
    const count = size / 2 ** round;
    for (let slot = 0; slot < count; slot++) {
      out.push({ round, slot, team1: null, team2: null, winner: null, is_bye: false });
    }
  }
  const find = (round: number, slot: number) => out.find((m) => m.round === round && m.slot === slot)!;
  for (let slot = 0; slot < size / 2; slot++) {
    const m = find(1, slot);
    m.team1 = teamIds[order[slot * 2] - 1] ?? null;
    m.team2 = teamIds[order[slot * 2 + 1] - 1] ?? null;
    if (m.team1 === null || m.team2 === null) {
      // A bye: the team with no opponent goes straight through.
      m.is_bye = true;
      m.winner = m.team1 ?? m.team2;
      if (rounds > 1) {
        const next = find(2, Math.floor(slot / 2));
        if (slot % 2 === 0) next.team1 = m.winner;
        else next.team2 = m.winner;
      }
    }
  }
  return out;
}

interface Standing {
  team_id: number;
  played: number;
  wins: number;
  losses: number;
  maps_won: number;
  maps_lost: number;
  /** Points leagues only: match points plus bonus points from seeding minors. */
  points?: number;
  bonus?: number;
}

export interface TableRules {
  /** 'points': rank by points (15 clean win, 10 win, 5 close loss, 0 loss), then head-to-head. */
  scoring?: "wins" | "points";
  /** Bonus points per team from minor tournaments that count for seeding. */
  bonus?: Map<number, number>;
}

/** Points one side gets for a finished league match (Richard's option B). */
export function matchPoints(won: boolean, mine: number, theirs: number) {
  if (won) return theirs === 0 ? 15 : 10; // a forfeit win is recorded as a clean sweep
  return theirs - mine === 1 ? 5 : 0;
}

/**
 * League table. Wins-only leagues: most wins, then map difference, then maps won.
 * Points leagues: most points, then head-to-head between the tied teams, then map difference, then maps won.
 */
export function computeStandings(teamIds: number[], matches: MatchRow[], rules: TableRules = {}): Standing[] {
  const usePoints = rules.scoring === "points";
  const table = new Map<number, Standing>(
    teamIds.map((id) => [id, { team_id: id, played: 0, wins: 0, losses: 0, maps_won: 0, maps_lost: 0,
      ...(usePoints ? { points: rules.bonus?.get(id) ?? 0, bonus: rules.bonus?.get(id) ?? 0 } : {}) }]),
  );
  const done = matches.filter((m) => m.status === "completed" && !m.is_bye && m.team1_id !== null && m.team2_id !== null);
  for (const m of done) {
    const a = table.get(m.team1_id!);
    const b = table.get(m.team2_id!);
    if (!a || !b) continue;
    const s1 = m.score1 ?? 0;
    const s2 = m.score2 ?? 0;
    a.played++;
    b.played++;
    a.maps_won += s1;
    a.maps_lost += s2;
    b.maps_won += s2;
    b.maps_lost += s1;
    const aWon = m.winner_id === m.team1_id;
    if (aWon) {
      a.wins++;
      b.losses++;
    } else {
      b.wins++;
      a.losses++;
    }
    if (usePoints) {
      a.points! += matchPoints(aWon, s1, s2);
      b.points! += matchPoints(!aWon, s2, s1);
    }
  }
  const rows = [...table.values()];
  const diff = (x: Standing) => x.maps_won - x.maps_lost;
  if (!usePoints) {
    return rows.sort((x, y) => y.wins - x.wins || diff(y) - diff(x) || y.maps_won - x.maps_won || x.losses - y.losses);
  }
  // Head-to-head: points from the matches between the teams tied on points.
  const h2h = new Map<number, number>();
  const byPoints = new Map<number, number[]>();
  for (const r of rows) byPoints.set(r.points!, [...(byPoints.get(r.points!) ?? []), r.team_id]);
  for (const tied of byPoints.values()) {
    if (tied.length < 2) continue;
    const set = new Set(tied);
    for (const m of done) {
      if (!set.has(m.team1_id!) || !set.has(m.team2_id!)) continue;
      const aWon = m.winner_id === m.team1_id;
      h2h.set(m.team1_id!, (h2h.get(m.team1_id!) ?? 0) + matchPoints(aWon, m.score1 ?? 0, m.score2 ?? 0));
      h2h.set(m.team2_id!, (h2h.get(m.team2_id!) ?? 0) + matchPoints(!aWon, m.score2 ?? 0, m.score1 ?? 0));
    }
  }
  return rows.sort(
    (x, y) => y.points! - x.points! || (h2h.get(y.team_id) ?? 0) - (h2h.get(x.team_id) ?? 0) || diff(y) - diff(x) || y.maps_won - x.maps_won,
  );
}

/**
 * Bonus points from this league's finished minors that count for seeding: 1st 15, 2nd 10, 3rd/4th 5.
 * Only points leagues with minor bonuses switched on get them.
 */
export async function leagueRules(db: D1Database, event: EventRow): Promise<TableRules> {
  if (event.scoring !== "points") return { scoring: "wins" };
  const bonus = new Map<number, number>();
  if (event.minor_bonus) {
    const minors = await db
      .prepare("SELECT id, champion_id FROM events WHERE parent_event_id = ? AND minor_seeding = 1 AND status = 'completed'")
      .bind(event.id)
      .all<{ id: number; champion_id: number | null }>();
    for (const mi of minors.results) {
      const ms = await db.prepare("SELECT * FROM matches WHERE event_id = ?").bind(mi.id).all<MatchRow>();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const [team, place] of placements("tournament", mi.champion_id, ms.results as any)) {
        const pts = place === 1 ? 15 : place === 2 ? 10 : place <= 4 ? 5 : 0;
        if (pts) bonus.set(team, (bonus.get(team) ?? 0) + pts);
      }
    }
  }
  return { scoring: "points", bonus };
}

/** League settings from the create form, or an error message. */
function checkLeagueOptions(body: Record<string, unknown>, maxTeams: number) {
  const groups = Number(body.groups ?? 1);
  if (!Number.isInteger(groups) || groups < 1 || groups > MAX_GROUPS) return `Groups must be a whole number from 1 to ${MAX_GROUPS}.`;
  let weeks: number | null = null;
  if (body.weeks !== undefined && body.weeks !== null && body.weeks !== "") {
    weeks = Number(body.weeks);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > MAX_WEEKS) return `Weeks must be a whole number from 1 to ${MAX_WEEKS}.`;
  }
  const robins = Number(body.round_robins ?? 1);
  if (!Number.isInteger(robins) || robins < 1 || robins > MAX_ROUND_ROBINS) return `Teams can play each other 1 to ${MAX_ROUND_ROBINS} times.`;
  const format = String(body.playoff_format ?? "none");
  if (format !== "none" && format !== "single" && format !== "double") return "Choose no playoffs, single elimination or double elimination.";
  let wb = 0;
  let lb = 0;
  if (format !== "none") {
    wb = Number(body.playoff_wb_per_group);
    lb = format === "double" ? Number(body.playoff_lb_per_group ?? 0) : 0;
    if (!Number.isInteger(wb) || wb < 1 || wb > 64) return "Choose how many teams from each group make the playoffs (at least 1).";
    if (!Number.isInteger(lb) || lb < 0 || lb > 64) return "Losers-bracket spots per group must be a whole number from 0 to 64.";
    if (groups * wb < 2) return "At least 2 teams need to make the playoffs. Raise the number per group or add groups.";
  }
  if (maxTeams > 0) {
    if (groups * 2 > maxTeams) return `${groups} groups need at least ${groups * 2} teams (2 per group).`;
    if (groups * (wb + lb) > maxTeams) return `The playoffs take ${groups * (wb + lb)} teams but the league allows only ${maxTeams}.`;
  }
  const reset = body.playoff_reset === false || body.playoff_reset === 0 || body.playoff_reset === "0" ? 0 : 1;
  return { groups, weeks, format, wb, lb, reset, robins };
}

/** The last week of league play (the highest week of the league-play matches). */
export function lastLeagueWeek(matches: Pick<MatchRow, "stage" | "week" | "round">[]) {
  return Math.max(0, ...matches.filter((m) => m.stage !== "playoff").map((m) => m.week ?? m.round));
}

/** League-play matches only (not the playoffs). */
function groupStage(matches: MatchRow[]) {
  return matches.filter((m) => m.stage !== "playoff");
}

/** Standings for each group, in group order. Teams from before groups existed are in group 1. */
export function groupStandings(event: EventRow, teams: { team_id: number; group_no: number | null }[], matches: MatchRow[], rules: TableRules = {}) {
  const league = groupStage(matches);
  const out: { group: number; standings: Standing[] }[] = [];
  for (let g = 1; g <= Math.max(1, event.groups || 1); g++) {
    const ids = teams.filter((t) => (t.group_no ?? 1) === g).map((t) => t.team_id);
    out.push({ group: g, standings: computeStandings(ids, league.filter((m) => (m.group_no ?? 1) === g), rules) });
  }
  return out;
}

export const TEAM_SIZES = [4, 3, 2, 1];

/** True when the event records which players compete for each entry (tournaments signed up since formats came in). */
async function usesPicks(db: D1Database, eventId: number) {
  return !!(await db.prepare("SELECT 1 AS x FROM event_players WHERE event_id = ? LIMIT 1").bind(eventId).first());
}

/** A player's hidden 1v1 "team" (created the first time they enter a 1v1). */
async function soloTeam(db: D1Database, user: { id: number; username: string }) {
  const found = await db.prepare("SELECT id FROM teams WHERE solo_user_id = ?").bind(user.id).first<{ id: number }>();
  if (found) return found.id;
  // Real team names can't contain brackets, so this name never clashes with one.
  const tag = user.username.replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase() || "1V1";
  const row = await db
    .prepare(
      `INSERT INTO teams (name, tag, captain_id, owner_id, join_code, created_at, solo_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(`${user.username} (1v1)`, tag, user.id, user.id, `solo-${user.id}-${crypto.randomUUID()}`, Date.now(), user.id)
    .first<{ id: number }>();
  return row!.id;
}

// ---- List events (anyone, logged in or not) ----
events.get("/events", async (c) => {
  const user = c.get("user");
  // ?host=<username>: only that host's events (the Leagues page "hosted by" view, linked from the partner leagues menu).
  const hostName = (c.req.query("host") ?? "").trim();
  const host = hostName
    ? await c.env.DB.prepare("SELECT id, username, is_partner FROM users WHERE username = ? COLLATE NOCASE").bind(hostName).first<{ id: number; username: string; is_partner: number }>()
    : null;
  const rows = await c.env.DB.prepare(
    `SELECT e.id, e.kind, e.name, e.game, e.max_teams, e.best_of, e.starts_at, e.status, e.created_at,
            e.groups, e.weeks, e.matches_per_week, e.round_robins, e.signup_approval, e.casters_allowed, e.adults_only, e.playoff_format, e.team_size, e.game_mode, u.username AS organizer,
            e.visibility, e.public_at, u.is_partner AS partner, e.series_id, e.series_season, sr.name AS series_name,
            e.parent_event_id, pe.name AS parent_name, e.division, e.logo_at, sr.logo_at AS series_logo_at,
            (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = e.id) AS team_count,
            COALESCE(cu.username, ct.name) AS champion_name, ct.tag AS champion_tag
       FROM events e
       JOIN users u ON u.id = e.organizer_id
       LEFT JOIN teams ct ON ct.id = e.champion_id
       LEFT JOIN users cu ON cu.id = ct.solo_user_id
       LEFT JOIN series sr ON sr.id = e.series_id
       LEFT JOIN events pe ON pe.id = e.parent_event_id
      WHERE (?1 IS NULL OR e.organizer_id = ?1)
        -- Private events only show to their host, event admins, players in them and event-managing staff.
        AND (?2 = 1 OR ${seenBySql("e", "?3")})
      ORDER BY CASE e.status WHEN 'registration' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
               u.is_partner DESC, -- partnered hosts' events first in each tab
               COALESCE(e.starts_at, e.created_at) DESC
      LIMIT 200`,
  )
    .bind(hostName ? (host?.id ?? -1) : null, seesAllEvents(user) ? 1 : 0, user?.id ?? -1)
    .all<{ partner: number }>();
  return c.json({ events: rows.results.map((e) => ({ ...e, partner: !!e.partner })),
    host: hostName ? (host ? { username: host.username, partner: !!host.is_partner } : null) : undefined, can_create: { league: canCreate(user, "league"), tournament: canCreate(user, "tournament") }, limits: LIMITS, best_of_options: BEST_OF, default_best_of: DEFAULT_BEST_OF, final_best_of_options: FINAL_BEST_OF,
    game_modes: GAME_MODES });
});

// ---- Create an event ----
events.post("/events", requireUser, async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const kind = String(body.kind ?? "");
  if (kind !== "league" && kind !== "tournament") return fail(c, 400, "Choose league or tournament.");
  // Minor tournament: a tournament inside one of the host's leagues. The league's host can add one
  // even without tournament hosting rights.
  let parent: EventRow | null = null;
  if (body.minor_of !== undefined && body.minor_of !== null && body.minor_of !== "") {
    parent = await getEvent(c, Number(body.minor_of));
    if (!parent || parent.kind !== "league") return fail(c, 404, "That league doesn't exist any more.");
    if (kind !== "tournament") return fail(c, 400, "Only tournaments can be added to a league as a minor.");
    if (!isOwner(user, parent)) return fail(c, 403, "Only the league's host can add a minor tournament to it.");
    if (parent.status === "completed") return fail(c, 409, `${parent.name} is finished, so it can't get a new minor tournament.`);
  }
  if (!canCreate(user, kind) && !(parent && (user.can_host_leagues || user.is_admin)))
    return fail(c, 403, `Only admins and players approved to host ${kind}s can create one.`);
  if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
  const unverified = verificationProblem(c.env, user);
  if (unverified) return fail(c, 403, unverified);
  const name = String(body.name ?? "").trim().replace(/\s+/g, " ");
  if (!EVENT_NAME_RE.test(name))
    return fail(c, 400, "Name must be 3 to 60 characters (letters, numbers, spaces and simple punctuation).");
  // Skill divisions: one event per division, all with the settings below.
  const divisions = checkDivisions(body.divisions, name);
  if (typeof divisions === "string") return fail(c, 400, divisions);
  if (divisions && parent) return fail(c, 400, "A minor tournament can't have divisions.");
  // Every event is for the current Call of Duty, so there is no game to pick (the old column stays empty).
  const game = "";
  // Every event follows the official CDL rules (the "CDL Rules" pop-up), so there is no rules box any more.
  const description = "";
  const maxTeams = Number(body.max_teams);
  const { min, max } = LIMITS[kind];
  if (!Number.isSafeInteger(maxTeams) || maxTeams < min || (max !== null && maxTeams > max))
    return fail(c, 400, max === null ? `Enter how many teams can join (at least ${min}).` : `A ${kind} can have between ${min} and ${max} teams.`);
  const league = kind === "league" ? checkLeagueOptions(body, maxTeams) : null;
  if (typeof league === "string") return fail(c, 400, league);
  const bestOf = Number(body.best_of ?? DEFAULT_BEST_OF[kind]);
  if (!(BEST_OF[kind] as readonly number[]).includes(bestOf))
    return fail(c, 400, kind === "league" ? "League matches must be best of 5 or 7." : "Matches must be best of 1, 3, 5 or 7.");
  // Tournaments can be 4v4, 3v3, 2v2 or 1v1. Leagues are always 4v4 with subs.
  const teamSize = kind === "tournament" ? Number(body.team_size ?? 4) : 4;
  if (!TEAM_SIZES.includes(teamSize)) return fail(c, 400, "Choose 4v4, 3v3, 2v2 or 1v1.");
  // Richard's rule: 1v1, 2v2 and 3v3 tournaments play best of 1 or 3 only (grand final included).
  const shortOnly = kind === "tournament" && teamSize < 4;
  if (shortOnly && bestOf > 3) return fail(c, 400, `${teamSize}v${teamSize} tournaments are best of 1 or best of 3.`);
  let finalBestOf: number | null = null;
  if (league && league.format !== "none") {
    finalBestOf = Number(body.final_best_of ?? bestOf);
    if (!FINAL_BEST_OF.includes(finalBestOf)) return fail(c, 400, "The grand final must be best of 5 or 7.");
  }
  // Tournaments: single elimination (default) or double elimination. Double gets a grand final whose
  // length the host picks from any of the best-of options, and an optional bracket reset.
  let tourneyFormat: "single" | "double" = "single";
  let tourneyReset = 1;
  if (kind === "tournament") {
    const f = String(body.playoff_format ?? "single");
    if (f !== "single" && f !== "double") return fail(c, 400, "Choose single or double elimination.");
    tourneyFormat = f;
    if (f === "double") {
      finalBestOf = Number(body.final_best_of ?? bestOf);
      if (!(BEST_OF.tournament as readonly number[]).includes(finalBestOf)) return fail(c, 400, "The grand final must be best of 1, 3, 5 or 7.");
      if (shortOnly && finalBestOf > 3) return fail(c, 400, `In a ${teamSize}v${teamSize} tournament the grand final is best of 1 or best of 3.`);
      tourneyReset = body.playoff_reset === false || body.playoff_reset === 0 || body.playoff_reset === "0" ? 0 : 1;
    }
  }
  // Tournaments: a best of 1 plays one mode; a best of 3 plays one mode on every map or all 3 in the
  // CDL mode order; best of 5 and 7 always play all 3 (Richard's choice). Teams agree on maps from the
  // CDL pool. Leagues always follow the CDL mode order.
  let gameMode: string | null = null;
  if (kind === "tournament") {
    gameMode = bestOf >= 5 ? "all" : String(body.game_mode ?? "");
    // Hijack is not offered as a single-mode choice (Richard's rule); it is still played as part of
    // "all 3". Old Hijack-only tournaments keep their mode and still display (GAME_MODES keeps it).
    if (gameMode === "hijack") return fail(c, 400, "Hijack can't be picked on its own. Choose Hardpoint, Search and Destroy or all 3.");
    if (bestOf === 1 && !["hardpoint", "snd"].includes(gameMode))
      return fail(c, 400, "A best of 1 needs one game mode: Hardpoint or Search and Destroy.");
    if (!(gameMode in GAME_MODES)) return fail(c, 400, "Choose the game mode: Hardpoint, Search and Destroy or all 3.");
    // 1v1 tournaments are Search and Destroy only (Richard's rule).
    if (teamSize === 1 && gameMode !== "snd") return fail(c, 400, "1v1 tournaments are Search and Destroy only.");
  }
  let startsAt: number | null = null;
  if (body.starts_at !== undefined && body.starts_at !== null && body.starts_at !== "") {
    startsAt = Number(body.starts_at);
    if (!Number.isFinite(startsAt) || startsAt <= 0) return fail(c, 400, "That start date isn't valid.");
  }
  // Tournaments: optional check-in window before the start (see checkin.ts).
  const checkinMinutes = kind === "tournament" ? Number(body.checkin_minutes ?? 0) : 0;
  if (!CHECKIN_WINDOWS.includes(checkinMinutes)) return fail(c, 400, "Pick a check-in window.");
  if (checkinMinutes && !startsAt) return fail(c, 400, "Check-in needs a start time: it opens before the tournament starts. Add a start time or turn check-in off.");
  // Tournaments: optionally played over several days, a number of rounds per day (host tools can place rounds by hand).
  let tourneyDays: string | null = null;
  if (kind === "tournament" && body.tournament_days && typeof body.tournament_days === "object") {
    const cfg = checkDays(
      { kind, playoff_format: tourneyFormat, playoff_reset: tourneyReset, starts_at: startsAt, started_at: null },
      Math.min(maxTeams, 64), { per_day: (body.tournament_days as Record<string, unknown>).per_day },
    );
    if (typeof cfg === "string") return fail(c, 400, cfg);
    tourneyDays = JSON.stringify(cfg);
  }
  // Leagues: points table (default for new leagues) or wins only, and whether seeding minors give bonus points.
  let scoring: "wins" | "points" = "wins";
  let minorBonus = 0;
  // Leagues: "Sign-ups need host approval" (off unless the host turns it on).
  const groupMode = kind === "league" && body.group_mode === "manual" ? "manual" : "random";
  const signupApproval = kind === "league" && (body.signup_approval === true || body.signup_approval === 1 || body.signup_approval === "1") ? 1 : 0;
  // "Casters allowed" (leagues and tournaments): teams can ask for a caster. Off unless switched on.
  const castersAllowed = body.casters_allowed === true || body.casters_allowed === 1 || body.casters_allowed === "1" ? 1 : 0;
  // "18+ only" (leagues and tournaments). A minor of an 18+ league is always 18+ too.
  const adultsOnly = parent?.adults_only || body.adults_only === true || body.adults_only === 1 || body.adults_only === "1" ? 1 : 0;
  // Public (default) or private, with an optional time it goes public by itself (see src/visibility.ts).
  const vis = checkVisibility(body);
  if (typeof vis === "string") return fail(c, 400, vis);
  // The host's own Discord server (optional; a minor's create form starts with its league's link).
  const discordInvite = parseDiscordInvite(body.discord_invite);
  if (discordInvite && typeof discordInvite === "object") return fail(c, 400, discordInvite.error);
  if (kind === "league") {
    scoring = String(body.scoring ?? "points") === "wins" ? "wins" : "points";
    minorBonus = scoring === "points" && body.minor_bonus !== false && body.minor_bonus !== 0 && body.minor_bonus !== "0" ? 1 : 0;
  }
  // A minor that counts for seeding: every league team is entered automatically and earns bonus points.
  // It needs a points league with minor bonuses on, during league play (so the teams are set), and is 4v4.
  const minorSeeding = !!parent && (body.minor_seeding === true || body.minor_seeding === 1 || body.minor_seeding === "1");
  if (minorSeeding && parent) {
    if (parent.scoring !== "points" || !parent.minor_bonus)
      return fail(c, 400, `${parent.name} doesn't give bonus points for minors, so this minor can only be "just for fun".`);
    if (parent.status !== "in_progress" || parent.phase === "playoffs")
      return fail(c, 409, "A minor that counts for seeding can only be added during league play, once the league has started and before the playoffs.");
    if (teamSize !== 4) return fail(c, 400, "A minor that counts for seeding is 4v4, like the league.");
  }
  // Optionally a season of one of the host's series (or Season 1 of a new one). Checked last, since
  // a new series is created here.
  // With divisions, a new series is one series per division, so each has its own seasons.
  const inSeries = parent || divisions ? null : await seriesForNewEvent(c.env.DB, user, kind, body);
  if (typeof inSeries === "string") return fail(c, 400, inSeries);
  const divisionSeries = divisions ? await seriesForDivisions(c.env.DB, user, kind, body, divisions) : null;
  if (typeof divisionSeries === "string") return fail(c, 400, divisionSeries);

  const divisionSet = divisions ? crypto.randomUUID() : null;
  const insert = (eventName: string, division: string | null, inSeries: { id: number; season: number } | null) => c.env.DB.prepare(
    `INSERT INTO events (kind, name, game, description, max_teams, best_of, starts_at, organizer_id, created_at,
                         groups, weeks, playoff_format, playoff_wb_per_group, playoff_lb_per_group, playoff_reset, final_best_of, team_size, game_mode, checkin_minutes, series_id, series_season, parent_event_id, league_teams_only,
                         scoring, minor_bonus, minor_seeding, round_robins, signup_approval, casters_allowed, adults_only, tournament_days, visibility, public_at, discord_invite, group_mode, division, division_set)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      kind, eventName, game, description, maxTeams, bestOf, startsAt, user.id, Date.now(),
      league?.groups ?? 1, league?.weeks ?? null, league?.format ?? (tourneyFormat === "double" ? "double" : "none"), league?.wb ?? 0, league?.lb ?? 0,
      league?.reset ?? tourneyReset, finalBestOf, teamSize, gameMode, checkinMinutes,
      inSeries?.id ?? null, inSeries?.season ?? null,
      parent?.id ?? null, parent && (minorSeeding || (body.league_teams_only !== false && body.league_teams_only !== 0)) ? 1 : 0,
      scoring, minorBonus, minorSeeding ? 1 : 0, league?.robins ?? 1, signupApproval, castersAllowed, adultsOnly, tourneyDays, vis.visibility, vis.public_at, discordInvite, groupMode,
      division, divisionSet,
    );
  if (divisions) {
    // One batch, so either every division is created or none is.
    const made = await c.env.DB.batch<{ id: number }>(divisions.map((d, i) => insert(divisionName(name, d), d, divisionSeries?.[i] ?? null)));
    const created = made.map((r, i) => ({ id: r.results[0].id, series_id: divisionSeries?.[i].id ?? null, new_series: !!divisionSeries }));
    return c.json({ event: created[0], events: created }, 201);
  }
  const row = await insert(name, null, inSeries).first<{ id: number }>();
  if (minorSeeding && parent) {
    // Every team in the league is entered (it plays with its active roster, like in the league).
    await c.env.DB.prepare(
      `INSERT INTO event_teams (event_id, team_id, registered_by, registered_at)
       SELECT ?, team_id, ?, ? FROM event_teams WHERE event_id = ?`,
    )
      .bind(row!.id, user.id, Date.now(), parent.id)
      .run();
    const link = `/event?id=${row!.id}`;
    const message = `Your team is entered in ${name}, a minor tournament in ${parent.name} that gives bonus league points (1st 15, 2nd 10, 3rd/4th 5).`;
    const teamIds = await c.env.DB.prepare("SELECT team_id FROM event_teams WHERE event_id = ?").bind(parent.id).all<{ team_id: number }>();
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT u, ?1, ?2, ?3, ?4 FROM (
           SELECT t.owner_id AS u FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?5
           UNION SELECT t.captain_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?5
         ) WHERE u IS NOT NULL`,
      ).bind(row!.id, message, link, Date.now(), parent.id),
      ...teamIds.results.map((t) => teamAlert(c.env.DB, "signups_entries", t.team_id, row!.id, message, link)),
    ]);
  }
  // series_id lets the form put the logo on a series it just created, too.
  const created = { id: row!.id, series_id: inSeries?.id ?? null, new_series: !!inSeries && inSeries.season === 1 };
  return c.json({ event: created, events: [created] }, 201);
});

// ---- View an event: teams, matches, standings ----
events.get("/events/:id", async (c) => {
  const user = c.get("user");
  // No-show reports nobody answered in time become forfeits (the cron does this every minute too).
  if (idParam(c, "id")) await expireNoShows(c.env, { eventId: idParam(c, "id")! });
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  const db = c.env.DB;
  // Matches whose day (or the tournament's start time) has come become ready (the cron does this every minute too).
  if (event.kind === "tournament" && (event.tournament_days || event.starts_at) && event.status === "in_progress") await markReady(db, event);

  // The viewer's teams, plus their hidden 1v1 entry if they have one.
  const memberOf = user
    ? await db
        .prepare("SELECT team_id FROM team_members WHERE user_id = ?1 UNION SELECT id FROM teams WHERE solo_user_id = ?1")
        .bind(user.id)
        .all<{ team_id: number }>()
    : { results: [] as { team_id: number }[] };
  const admins = await db
    .prepare("SELECT u.id, u.username FROM event_admins a JOIN users u ON u.id = a.user_id WHERE a.event_id = ? ORDER BY a.added_at")
    .bind(event.id)
    .all<{ id: number; username: string }>();
  // Lineups with in-game names, so teams can check who is in the lobby. Tournaments show the
  // players picked at sign-up; leagues (and older tournaments) show the active roster.
  const picks = await usesPicks(db, event.id);
  const rosterRows = await db
    .prepare(
      picks
        ? `SELECT p.team_id, u.username, u.ign, 'starter' AS roster_role
             FROM event_players p JOIN users u ON u.id = p.user_id
            WHERE p.event_id = ? ORDER BY p.team_id, u.username`
        : `SELECT m.team_id, u.username, u.ign, m.roster_role
             FROM event_teams et JOIN team_members m ON m.team_id = et.team_id JOIN users u ON u.id = m.user_id
            WHERE et.event_id = ? AND m.roster_role IS NOT NULL
            ORDER BY m.team_id, CASE m.roster_role WHEN 'starter' THEN 0 ELSE 1 END, u.username`,
    )
    .bind(event.id)
    .all<{ team_id: number; username: string; ign: string | null; roster_role: string }>();
  const rosters: Record<number, { username: string; ign: string | null; role: string }[]> = {};
  for (const r of rosterRows.results) (rosters[r.team_id] ??= []).push({ username: r.username, ign: r.ign, role: r.roster_role });
  const [organizer, teamRows, matchRows, myTeams] = await Promise.all([
    db.prepare("SELECT username, is_partner FROM users WHERE id = ?").bind(event.organizer_id).first<{ username: string; is_partner: number }>(),
    db
      .prepare(
        `SELECT t.id, COALESCE(su.username, t.name) AS name, t.tag, t.logo_at, et.seed, et.group_no, et.registered_at, et.checked_in_at,
                (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS member_count,
                su.username AS solo_username, su.avatar_at AS solo_avatar_at, t.solo_user_id
           FROM event_teams et JOIN teams t ON t.id = et.team_id
           LEFT JOIN users su ON su.id = t.solo_user_id
          WHERE et.event_id = ?
          ORDER BY COALESCE(et.seed, 9999), et.registered_at`,
      )
      .bind(event.id)
      .all<{ id: number; name: string; tag: string; logo_at: number | null; seed: number | null; group_no: number | null; registered_at: number; checked_in_at: number | null; member_count: number; solo_username: string | null; solo_avatar_at: number | null; solo_user_id: number | null }>(),
    db.prepare("SELECT * FROM matches WHERE event_id = ? ORDER BY round, slot").bind(event.id).all<MatchRow>(),
    user
      ? db
          .prepare("SELECT id, name, tag FROM teams WHERE (owner_id = ?1 OR captain_id = ?1) AND solo_user_id IS NULL ORDER BY name")
          .bind(user.id)
          .all<{ id: number; name: string; tag: string }>()
      : Promise.resolve({ results: [] as { id: number; name: string; tag: string }[] }),
  ]);

  const teams = teamRows.results;
  const registered = new Set(teams.map((t) => t.id));
  // Sign-ups waiting for the host's approval (leagues with "Sign-ups need host approval").
  const pendingRows = await db
    .prepare(
      `SELECT t.id, t.name, t.tag, t.logo_at, r.requested_at, ru.username AS requested_by,
              (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS member_count
         FROM event_signup_requests r JOIN teams t ON t.id = r.team_id LEFT JOIN users ru ON ru.id = r.requested_by
        WHERE r.event_id = ? ORDER BY r.requested_at`,
    )
    .bind(event.id)
    .all<{ id: number; name: string; tag: string; logo_at: number | null; requested_at: number; requested_by: string | null; member_count: number }>();
  const pendingIds = new Set(pendingRows.results.map((t) => t.id));
  const matches = matchRows.results;
  // Starters of the viewer's teams, so the sign-up box can ask which of them will play (team tournaments).
  const starters: Record<number, { id: number; username: string; ign: string | null; banned: boolean; no_activision: boolean; under_18: boolean }[]> = {};
  if (event.kind === "tournament" && event.team_size > 1 && event.status === "registration" && myTeams.results.length) {
    const rows = await db
      .prepare(
        `SELECT m.team_id, u.id, u.username, u.ign, u.activision_id, u.banned_until, u.birth_date FROM team_members m JOIN users u ON u.id = m.user_id
          WHERE m.roster_role = 'starter' AND m.team_id IN (SELECT value FROM json_each(?)) ORDER BY u.username`,
      )
      .bind(JSON.stringify(myTeams.results.map((t) => t.id)))
      .all<{ team_id: number; id: number; username: string; ign: string | null; activision_id: string | null; banned_until: number | null; birth_date: string | null }>();
    for (const r of rows.results)
      (starters[r.team_id] ??= []).push({
        id: r.id, username: r.username, ign: r.ign, banned: isBanned(r.banned_until), no_activision: REQUIRE_ACTIVISION_ID && !r.activision_id,
        // Only said in 18+ events, and only to the team's own owner or captain.
        under_18: !!event.adults_only && !isAdult(r.birth_date),
      });
  }
  const soloId = user ? (await db.prepare("SELECT id FROM teams WHERE solo_user_id = ?").bind(user.id).first<{ id: number }>())?.id : undefined;
  const rules: TableRules = event.kind === "league" ? await leagueRules(db, event) : {};
  const manages = await canManage(c, user, event);

  const seriesLogoAt = event.series_id
    ? (await db.prepare("SELECT logo_at FROM series WHERE id = ?").bind(event.series_id).first<{ logo_at: number | null }>())?.logo_at ?? null
    : null;

  return c.json({
    event: (({ discord_webhook: _hook, discord_routes: _routes, ...rest }) => ({ ...rest, series_logo_at: seriesLogoAt, organizer: organizer?.username ?? "unknown", partner: !!organizer?.is_partner }))(event),
    // The host's series this event is a season of, with every season for the season switcher.
    series: event.parent_event_id ? null : await seriesInfo(db, event),
    // The other skill divisions created together with this one (empty without divisions).
    divisions: await divisionsOf(db, user, event),
    // Minor tournaments: the league this one belongs to, or (for a league) the minors inside it.
    parent: event.parent_event_id
      ? await db.prepare("SELECT id, name, status FROM events WHERE id = ?").bind(event.parent_event_id).first()
      : null,
    minors: event.kind === "league" ? await minorsOf(db, [event.id]) : [],
    // Tournament check-in: when it opens and closes, and whether it's open now.
    checkin: checkinWindow(event) ? { ...checkinWindow(event)!, state: checkinState(event), minutes: event.checkin_minutes } : null,
    checkin_windows: CHECKIN_WINDOWS,
    // League playoffs: when playoff week 1 starts (null until known) and the week of each bracket round.
    playoff_schedule:
      event.kind === "league" && event.playoff_format !== "none"
        ? { start: playoffStart(event, lastLeagueWeek(matches)), rounds: playoffRounds(event) }
        : null,
    // Leagues: when each week and playoff week starts. Before the start it's a plan, only for the host.
    week_schedule:
      event.kind !== "league" ? null
      : event.status !== "registration" ? weekSchedule(event, lastLeagueWeek(matches), playoffWeekCount(event))
      : manages ? weekSchedule(event, (await matchesPerWeekPlan(db, event, null, null)).last_week, playoffWeekCount(event)) : null,
    // Tournaments: the day each bracket round is played on, and when each day starts.
    tournament_days: event.kind === "tournament" ? daysSummary(event, daysTeamCount(event, teams.length)) : null,
    server_now: Date.now(),
    event_admins: admins.results,
    // The host's announcements, newest first (the Announcements tab).
    announcements: await listAnnouncements(db, event.id),
    teams,
    pending_teams: pendingRows.results,
    matches: matches.map(({ veto, report_maps, counter_maps, map_scores, ...m }) => ({
      ...m,
      is_bye: !!m.is_bye,
      disputed: !!m.disputed,
      veto: vetoSummary(veto),
    })),
    rosters,
    standings: event.kind === "league" && event.status !== "registration" ? computeStandings([...registered], groupStage(matches), rules) : null,
    group_standings:
      event.kind === "league" && event.status !== "registration"
        ? groupStandings(event, teams.map((t) => ({ team_id: t.id, group_no: t.group_no })), matches, rules)
        : null,
    viewer: {
      logged_in: !!user,
      can_manage: manages,
      is_owner: isOwner(user, event),
      can_delete: isOwner(user, event) && (event.status === "registration" || !!user?.is_admin),
      // The host and event admins can read the match chats (site admins only see reported messages).
      match_chat_official: !!user && (event.organizer_id === user.id || (await isEventAdmin(c, user, event))),
      member_team_ids: memberOf.results.map((r) => r.team_id),
      // Teams the viewer runs matches for (owner, captain or coach), for "your turn" hints.
      lead_team_ids: user
        ? (
            await db
              .prepare("SELECT id FROM teams WHERE owner_id = ?1 OR captain_id = ?1 OR coach_id = ?1")
              .bind(user.id)
              .all<{ id: number }>()
          ).results.map((t) => t.id)
        : [],
      captain_teams: myTeams.results.map((t) => ({ ...t, registered: registered.has(t.id), pending: pendingIds.has(t.id), starters: starters[t.id] ?? [] })),
      // 1v1: whether the viewer has entered on their own, and their entry's id.
      solo_entry_id: soloId !== undefined && registered.has(soloId) ? soloId : null,
      // Teams (and the 1v1 entry) of the viewer already in another division of this event, by team id.
      other_divisions: user ? await otherDivisions(db, event, [...myTeams.results.map((t) => t.id), ...(soloId !== undefined ? [soloId] : [])]) : {},
      has_ign: !!user?.ign,
      // 1v1 in an 18+ event: whether the viewer can enter.
      is_adult: !!user && isAdult(user.birth_date),
      // Only the host sees whether the event's Discord channel is set up (never the webhook itself).
      discord: isOwner(user, event) ? alertSummary("event", event.discord_webhook, event.discord_routes) : null,
    },
  });
});

// Banned players can't sign teams up. With this on, a team also can't sign up while a banned
// player is one of its starters or subs.
const BLOCK_TEAMS_WITH_BANNED_PLAYERS = true;

/**
 * League sign-up checks on a team's active roster (starters and subs): in-game names, Activision IDs
 * and bans. Returns what's wrong, or null. Run again when the host approves a pending sign-up.
 */
async function leagueRosterProblem(db: D1Database, team: { id: number; name: string }, event: { adults_only: number }): Promise<string | null> {
  // Everyone on the active roster needs an in-game name so opponents can check the lobby.
  const noIgn = await db
    .prepare(
      `SELECT GROUP_CONCAT(u.username, ', ') AS names FROM team_members m JOIN users u ON u.id = m.user_id
        WHERE m.team_id = ? AND m.roster_role IS NOT NULL AND (u.ign IS NULL OR u.ign = '')`,
    )
    .bind(team.id)
    .first<{ names: string | null }>();
  if (noIgn?.names)
    return `Everyone on ${team.name}'s active roster needs an in-game name on their profile first. Missing: ${noIgn.names}.`;
  if (REQUIRE_ACTIVISION_ID) {
    const noAct = await db
      .prepare(
        `SELECT GROUP_CONCAT(u.username, ', ') AS names FROM team_members m JOIN users u ON u.id = m.user_id
          WHERE m.team_id = ? AND m.roster_role IS NOT NULL AND u.activision_id IS NULL`,
      )
      .bind(team.id)
      .first<{ names: string | null }>();
    if (noAct?.names)
      return `Everyone on ${team.name}'s active roster needs an Activision ID on their profile first (Settings > Game IDs). Missing: ${noAct.names}.`;
  }
  if (BLOCK_TEAMS_WITH_BANNED_PLAYERS) {
    const banned = await db
      .prepare(
        `SELECT GROUP_CONCAT(u.username, ', ') AS names FROM team_members m JOIN users u ON u.id = m.user_id
          WHERE m.team_id = ? AND m.roster_role IS NOT NULL AND u.banned_until > ?`,
      )
      .bind(team.id, Date.now())
      .first<{ names: string | null }>();
    if (banned?.names)
      return `${team.name} can't sign up while a banned player is on its active roster (${banned.names}). Take them off the starters and subs, or wait for the ban to end.`;
  }
  if (event.adults_only) {
    const young = await under18OnRoster(db, team.id);
    if (young.length) return adultsOnlyMessage(team.name, young, "active roster (starters and subs)");
  }
  return null;
}

/** Usernames on a team's active roster (starters and subs) who aren't 18+ (or have no date of birth on file). */
export async function under18OnRoster(db: D1Database, teamId: number) {
  const rows = await db
    .prepare("SELECT u.username, u.birth_date FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = ? AND m.roster_role IS NOT NULL")
    .bind(teamId)
    .all<{ username: string; birth_date: string | null }>();
  return rows.results.filter((r) => !isAdult(r.birth_date)).map((r) => r.username);
}

export function adultsOnlyMessage(teamName: string, names: string[], where: string) {
  return `This event is 18+ only, so everyone on ${teamName}'s ${where} must be 18 or over. Not 18+ (or no date of birth on file): ${names.join(", ")}.`;
}

// ---- Sign up: a team (owner or captain picks who plays in a tournament), or yourself for a 1v1 ----
events.post("/events/:id/teams", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (event.status !== "registration") return fail(c, 409, "Sign-ups for this event are closed.");
  const body = await readJson(c);
  const db = c.env.DB;
  if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
  if (!user.ign) return fail(c, 403, "Add your in-game name in Settings before signing up.");
  const unverified = verificationProblem(c.env, user);
  if (unverified) return fail(c, 403, unverified);
  const full = async () => {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM event_teams WHERE event_id = ?").bind(event.id).first<{ n: number }>();
    return event.max_teams > 0 && (count?.n ?? 0) >= event.max_teams;
  };

  if (event.minor_seeding) return fail(c, 409, "Every team in the league is entered in this minor automatically, so there's nothing to sign up for.");
  // Minor tournaments limited to the league's teams.
  const leagueOnly = event.league_teams_only && event.parent_event_id ? event.parent_event_id : null;
  const leagueName = leagueOnly ? (await db.prepare("SELECT name FROM events WHERE id = ?").bind(leagueOnly).first<{ name: string }>())?.name : null;

  // 1v1: players enter on their own, no team needed.
  if (event.kind === "tournament" && event.team_size === 1) {
    if (leagueOnly && !(await db
        .prepare("SELECT 1 AS x FROM event_teams et JOIN team_members m ON m.team_id = et.team_id WHERE et.event_id = ? AND m.user_id = ?")
        .bind(leagueOnly, user.id).first()))
      return fail(c, 403, `Only players on teams in ${leagueName} can enter this minor tournament.`);
    if (REQUIRE_ACTIVISION_ID && !user.activision_id) return fail(c, 403, "Add your Activision ID in Settings (Game IDs) before signing up.");
    if (event.adults_only && !isAdult(user.birth_date)) return fail(c, 403, "This tournament is 18+ only.");
    if (await full()) return fail(c, 409, "This tournament is full.");
    const teamId = await soloTeam(db, user);
    const elsewhere = (await otherDivisions(db, event, [teamId]))[teamId];
    if (elsewhere) return fail(c, 409, `You're already in the ${elsewhere} division, and you can only play in one.`);
    const r = await db
      .prepare("INSERT OR IGNORE INTO event_teams (event_id, team_id, registered_by, registered_at) VALUES (?, ?, ?, ?)")
      .bind(event.id, teamId, user.id, Date.now())
      .run();
    if (!r.meta.changes) return fail(c, 409, "You're already signed up.");
    await db.prepare("INSERT OR REPLACE INTO event_players (event_id, team_id, user_id) VALUES (?, ?, ?)").bind(event.id, teamId, user.id).run();
    return c.json({ ok: true }, 201);
  }

  const teamId = Number(body.teamId);
  const team = Number.isInteger(teamId)
    ? await db
        .prepare("SELECT id, name, owner_id, captain_id FROM teams WHERE id = ? AND solo_user_id IS NULL")
        .bind(teamId)
        .first<{ id: number; name: string; owner_id: number; captain_id: number }>()
    : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.owner_id !== user.id && team.captain_id !== user.id)
    return fail(c, 403, "Only the team owner or captain can sign the team up.");
  if (leagueOnly && !(await db.prepare("SELECT 1 AS x FROM event_teams WHERE event_id = ? AND team_id = ?").bind(leagueOnly, team.id).first()))
    return fail(c, 403, `Only teams playing in ${leagueName} can enter this minor tournament.`);

  const elsewhere = (await otherDivisions(db, event, [team.id]))[team.id];
  if (elsewhere) return fail(c, 409, `${team.name} is already in the ${elsewhere} division, and a team can only play in one.`);

  // Tournaments: pick exactly team_size starters to play (no subs). Only they are checked and credited.
  // Leagues: the whole active roster (starters and subs) plays, as before.
  let players: number[] = [];
  if (event.kind === "tournament") {
    const size = event.team_size;
    const raw: unknown[] = Array.isArray(body.players) ? body.players : [];
    players = [...new Set(raw.map(Number))];
    if (players.length !== size || !players.every((n) => Number.isInteger(n)))
      return fail(c, 400, `Pick exactly ${size} starters to play in this ${size}v${size} tournament.`);
    const rows = await db
      .prepare(
        `SELECT u.id, u.username, u.ign, u.activision_id, u.banned_until, u.birth_date FROM team_members m JOIN users u ON u.id = m.user_id
          WHERE m.team_id = ? AND m.roster_role = 'starter' AND u.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(team.id, JSON.stringify(players))
      .all<{ id: number; username: string; ign: string | null; activision_id: string | null; banned_until: number | null; birth_date: string | null }>();
    if (rows.results.length !== size)
      return fail(c, 400, `Only players in ${team.name}'s starting lineup can play. Subs aren't allowed in tournaments.`);
    const noIgn = rows.results.filter((r) => !r.ign).map((r) => r.username);
    if (noIgn.length) return fail(c, 403, `Every picked player needs an in-game name on their profile first. Missing: ${noIgn.join(", ")}.`);
    const noAct = REQUIRE_ACTIVISION_ID ? rows.results.filter((r) => !r.activision_id).map((r) => r.username) : [];
    if (noAct.length) return fail(c, 403, `Every picked player needs an Activision ID on their profile first (Settings > Game IDs). Missing: ${noAct.join(", ")}.`);
    const banned = rows.results.filter((r) => isBanned(r.banned_until)).map((r) => r.username);
    if (banned.length) return fail(c, 403, `Banned players can't play (${banned.join(", ")}). Pick someone else or wait for the ban to end.`);
    const young = event.adults_only ? rows.results.filter((r) => !isAdult(r.birth_date)).map((r) => r.username) : [];
    if (young.length) return fail(c, 403, `This tournament is 18+ only, so every picked player must be 18 or over. Not 18+ (or no date of birth on file): ${young.join(", ")}.`);
    const taken = await db
      .prepare("SELECT GROUP_CONCAT(u.username, ', ') AS names FROM event_players p JOIN users u ON u.id = p.user_id WHERE p.event_id = ? AND p.user_id IN (SELECT value FROM json_each(?))")
      .bind(event.id, JSON.stringify(players))
      .first<{ names: string | null }>();
    if (taken?.names) return fail(c, 409, `Already playing in this tournament for another entry: ${taken.names}.`);
  } else {
    const problem = await leagueRosterProblem(db, team, event);
    if (problem) return fail(c, 403, problem);
  }

  if (await full()) return fail(c, 409, "This event is full.");
  if (event.kind === "league" && event.signup_approval) {
    // The sign-up waits as "Pending" until the host or an event admin approves it.
    if (await db.prepare("SELECT 1 AS x FROM event_teams WHERE event_id = ? AND team_id = ?").bind(event.id, team.id).first())
      return fail(c, 409, `${team.name} is already signed up.`);
    const p = await db
      .prepare("INSERT OR IGNORE INTO event_signup_requests (event_id, team_id, requested_by, requested_at) VALUES (?, ?, ?, ?)")
      .bind(event.id, team.id, user.id, Date.now())
      .run();
    if (!p.meta.changes) return fail(c, 409, `${team.name}'s sign-up is already waiting for the host's approval.`);
    const link = `/event?id=${event.id}#teams`;
    const message = `${team.name} wants to sign up for ${event.name}. Approve or decline it on the Teams tab.`;
    await db.batch([
      db
        .prepare(
          `INSERT INTO notifications (user_id, event_id, message, link, created_at)
           SELECT u, ?1, ?2, ?3, ?4 FROM (SELECT organizer_id AS u FROM events WHERE id = ?1 UNION SELECT user_id FROM event_admins WHERE event_id = ?1)`,
        )
        .bind(event.id, message, link, Date.now()),
      eventAlert(db, "staff_signups", event.id, `**${team.name}** wants to sign up for **${event.name}** and is waiting for approval.`, link),
    ]);
    return c.json({ ok: true, pending: true }, 201);
  }
  const r = await db
    .prepare("INSERT OR IGNORE INTO event_teams (event_id, team_id, registered_by, registered_at) VALUES (?, ?, ?, ?)")
    .bind(event.id, team.id, user.id, Date.now())
    .run();
  if (!r.meta.changes) return fail(c, 409, `${team.name} is already signed up.`);
  if (players.length)
    await db
      .prepare("INSERT INTO event_players (event_id, team_id, user_id) SELECT ?1, ?2, value FROM json_each(?3)")
      .bind(event.id, team.id, JSON.stringify(players))
      .run();
  return c.json({ ok: true }, 201);
});

// ---- Captain withdraws a team, or the organizer removes one (only before it starts) ----
events.delete("/events/:id/teams/:teamId", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  const teamId = idParam(c, "teamId");
  if (!event || !teamId) return fail(c, 404, "Event not found.");
  if (event.status !== "registration") return fail(c, 409, "Teams can't leave once the event has started.");
  const team = await c.env.DB.prepare("SELECT owner_id, captain_id FROM teams WHERE id = ?")
    .bind(teamId)
    .first<{ owner_id: number; captain_id: number }>();
  const leads = team && (team.owner_id === user.id || team.captain_id === user.id);
  if (!(await canManage(c, user, event)) && !leads)
    return fail(c, 403, "Only the team owner or captain, or the event host, can do that.");
  const [r, p] = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM event_teams WHERE event_id = ? AND team_id = ?").bind(event.id, teamId),
    c.env.DB.prepare("DELETE FROM event_signup_requests WHERE event_id = ? AND team_id = ?").bind(event.id, teamId),
  ]);
  if (!r.meta.changes && !p.meta.changes) return fail(c, 404, "That team isn't signed up.");
  await c.env.DB.prepare("DELETE FROM event_players WHERE event_id = ? AND team_id = ?").bind(event.id, teamId).run();
  return c.json({ ok: true });
});

// ---- Sign-up approval (leagues with "Sign-ups need host approval") ----

/** Tells a team's owner and captain (on the site and in the team's Discord channel). */
function notifyTeamLeads(db: D1Database, teamId: number, eventId: number, message: string, link: string) {
  return [
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT u, ?1, ?2, ?3, ?4 FROM (SELECT owner_id AS u FROM teams WHERE id = ?5 UNION SELECT captain_id FROM teams WHERE id = ?5) WHERE u IS NOT NULL`,
      )
      .bind(eventId, message, link, Date.now(), teamId),
    teamAlert(db, "signups_entries", teamId, eventId, message, link),
  ];
}

/** When the league starts, sign-ups nobody approved are closed and their teams told. */
async function closePendingSignups(db: D1Database, event: EventRow) {
  const rows = await db.prepare("SELECT team_id FROM event_signup_requests WHERE event_id = ?").bind(event.id).all<{ team_id: number }>();
  if (!rows.results.length) return;
  const link = `/event?id=${event.id}`;
  const message = `${event.name} has started, and your team's sign-up wasn't approved in time, so it isn't playing.`;
  await db.batch([
    ...rows.results.flatMap((r) => notifyTeamLeads(db, r.team_id, event.id, message, link)),
    db.prepare("DELETE FROM event_signup_requests WHERE event_id = ?").bind(event.id),
  ]);
}

// Host or event admin approves a pending sign-up: the team becomes official (counts toward the limit
// and is placed in a group when the league starts). The usual sign-up checks are run again, since the
// roster may have changed while it waited.
events.post("/events/:id/requests/:teamId/approve", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  const teamId = idParam(c, "teamId");
  if (!event || !teamId) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can approve sign-ups.");
  if (event.status !== "registration") return fail(c, 409, "Sign-ups for this event are closed.");
  const db = c.env.DB;
  const team = await db
    .prepare("SELECT t.id, t.name FROM event_signup_requests r JOIN teams t ON t.id = r.team_id WHERE r.event_id = ? AND r.team_id = ?")
    .bind(event.id, teamId)
    .first<{ id: number; name: string }>();
  if (!team) return fail(c, 404, "That team has no sign-up waiting for approval.");
  const elsewhere = (await otherDivisions(db, event, [team.id]))[team.id];
  if (elsewhere) return fail(c, 409, `${team.name} is already in the ${elsewhere} division, and a team can only play in one. Decline this one, or take the team out of ${elsewhere} first.`);
  const problem = await leagueRosterProblem(db, team, event);
  if (problem) return fail(c, 409, `${problem} Decline it, or wait until the team fixes it.`);
  const count = await db.prepare("SELECT COUNT(*) AS n FROM event_teams WHERE event_id = ?").bind(event.id).first<{ n: number }>();
  if (event.max_teams > 0 && (count?.n ?? 0) >= event.max_teams)
    return fail(c, 409, `${event.name} already has ${event.max_teams} teams, so it's full. Decline this one or remove a team first.`);
  const req = await db
    .prepare("SELECT requested_by FROM event_signup_requests WHERE event_id = ? AND team_id = ?")
    .bind(event.id, team.id)
    .first<{ requested_by: number }>();
  const link = `/event?id=${event.id}`;
  const [moved] = await db.batch([
    db
      // Counted as signed up by whoever asked (or the approver, if that account is gone).
      .prepare("INSERT OR IGNORE INTO event_teams (event_id, team_id, registered_by, registered_at) VALUES (?, ?, COALESCE((SELECT id FROM users WHERE id = ?), ?), ?)")
      .bind(event.id, team.id, req!.requested_by, user.id, Date.now()),
    db.prepare("DELETE FROM event_signup_requests WHERE event_id = ? AND team_id = ?").bind(event.id, team.id),
    ...notifyTeamLeads(db, team.id, event.id, `${team.name}'s sign-up for ${event.name} was approved. You're in!`, link),
  ]);
  if (!moved.meta.changes) return fail(c, 409, `${team.name} is already signed up.`);
  return c.json({ ok: true });
});

// Host or event admin declines a pending sign-up. The team can sign up again later if they want.
events.post("/events/:id/requests/:teamId/decline", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  const teamId = idParam(c, "teamId");
  if (!event || !teamId) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can decline sign-ups.");
  const db = c.env.DB;
  const team = await db
    .prepare("SELECT t.id, t.name FROM event_signup_requests r JOIN teams t ON t.id = r.team_id WHERE r.event_id = ? AND r.team_id = ?")
    .bind(event.id, teamId)
    .first<{ id: number; name: string }>();
  if (!team) return fail(c, 404, "That team has no sign-up waiting for approval.");
  await db.batch([
    db.prepare("DELETE FROM event_signup_requests WHERE event_id = ? AND team_id = ?").bind(event.id, team.id),
    ...notifyTeamLeads(db, team.id, event.id, `${team.name}'s sign-up for ${event.name} was declined by the host.`, `/event?id=${event.id}`),
  ]);
  return c.json({ ok: true });
});

// The host turns "Sign-ups need host approval" on or off while sign-ups are open. Turning it off
// doesn't approve anyone: teams already waiting stay pending until approved or declined.
events.post("/events/:id/signup-approval", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.kind !== "league") return fail(c, 400, "Only leagues have sign-up approval.");
  if (event.status !== "registration") return fail(c, 409, "Sign-ups for this event are closed.");
  const body = await readJson(c);
  const on = body.on === true || body.on === 1 || body.on === "1" ? 1 : 0;
  await c.env.DB.prepare("UPDATE events SET signup_approval = ? WHERE id = ?").bind(on, event.id).run();
  return c.json({ ok: true, signup_approval: !!on });
});

// Leagues: the host picks how teams are put into groups, Random (drawn at the start) or Manual
// (picked on the Teams tab), any time before the start. Switching to Random clears the picks.
events.post("/events/:id/group-mode", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.kind !== "league") return fail(c, 400, "Only leagues have groups.");
  if (event.status !== "registration") return fail(c, 409, "The groups are already set. This can only be changed before the league starts.");
  const body = await readJson(c);
  const mode = body.mode === "manual" ? "manual" : body.mode === "random" ? "random" : null;
  if (!mode) return fail(c, 400, "Choose Random or Manual.");
  const db = c.env.DB;
  await db.batch([
    db.prepare("UPDATE events SET group_mode = ? WHERE id = ?").bind(mode, event.id),
    ...(mode === "random" ? [db.prepare("UPDATE event_teams SET group_no = NULL WHERE event_id = ?").bind(event.id)] : []),
  ]);
  return c.json({ ok: true, group_mode: mode });
});

// Manual groups: the host (or an event admin) puts a signed-up team in a group, or takes it out of
// one (group null). Only before the start; pending sign-ups can't be placed until approved.
events.post("/events/:id/teams/:teamId/group", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can pick groups.");
  if (event.kind !== "league") return fail(c, 400, "Only leagues have groups.");
  if (event.status !== "registration") return fail(c, 409, "The groups are already set. Groups can only be picked before the league starts.");
  if (event.group_mode !== "manual") return fail(c, 409, "This league's groups are drawn at random. Set How teams are put in groups to Manual in Host tools first.");
  const teamId = idParam(c, "teamId");
  const body = await readJson(c);
  const raw = body.group;
  const g = Math.max(1, event.groups || 1);
  const group = raw === null || raw === "" || raw === undefined || raw === 0 || raw === "0" ? null : Number(raw);
  if (group !== null && (!Number.isInteger(group) || group < 1 || group > g)) return fail(c, 400, `Pick a group from 1 to ${g}.`);
  const r = await c.env.DB.prepare("UPDATE event_teams SET group_no = ? WHERE event_id = ? AND team_id = ?").bind(group, event.id, teamId).run();
  if (!r.meta.changes) return fail(c, 404, "That team isn't signed up for this league.");
  return c.json({ ok: true, group_no: group });
});

// The host turns "18+ only" on or off while sign-ups are open. Turning it on is refused while any
// signed-up or pending team (or 1v1 player) doesn't meet it, so nobody is let in who shouldn't be.
events.post("/events/:id/adults-only", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.status !== "registration") return fail(c, 409, "18+ only can only be changed while sign-ups are open.");
  const body = await readJson(c);
  const on = body.on === true || body.on === 1 || body.on === "1" ? 1 : 0;
  const db = c.env.DB;
  if (on && event.kind === "league") {
    const teams = await db
      .prepare(
        `SELECT t.id, t.name FROM teams t
          WHERE t.id IN (SELECT team_id FROM event_teams WHERE event_id = ?1 UNION SELECT team_id FROM event_signup_requests WHERE event_id = ?1)`,
      )
      .bind(event.id)
      .all<{ id: number; name: string }>();
    const bad: string[] = [];
    for (const t of teams.results) if ((await under18OnRoster(db, t.id)).length) bad.push(t.name);
    if (bad.length)
      return fail(c, 409, `Can't turn on 18+ only yet: ${bad.join(", ")} ${bad.length === 1 ? "has" : "have"} a player on the active roster who isn't 18+ (or has no date of birth on file). Remove ${bad.length === 1 ? "that team" : "those teams"} first, or leave it off.`);
  } else if (on) {
    // Tournaments: only the players picked to play (the player themselves in a 1v1) count.
    const rows = await db
      .prepare(
        `SELECT COALESCE(su.username, t.name) AS name, u.birth_date FROM event_players p
           JOIN users u ON u.id = p.user_id JOIN teams t ON t.id = p.team_id LEFT JOIN users su ON su.id = t.solo_user_id
          WHERE p.event_id = ?`,
      )
      .bind(event.id)
      .all<{ name: string; birth_date: string | null }>();
    const bad = [...new Set(rows.results.filter((r) => !isAdult(r.birth_date)).map((r) => r.name))];
    if (bad.length)
      return fail(c, 409, `Can't turn on 18+ only yet: ${bad.join(", ")} ${bad.length === 1 ? "has" : "have"} a picked player who isn't 18+ (or has no date of birth on file). Remove ${bad.length === 1 ? "that entry" : "those entries"} first, or leave it off.`);
  }
  await db.prepare("UPDATE events SET adults_only = ? WHERE id = ?").bind(on, event.id).run();
  return c.json({ ok: true, adults_only: !!on });
});

// The host makes the event public or private (any time), optionally with a time it goes public by itself.
// Private events are left out of the public lists but still open from their link (src/visibility.ts).
events.post("/events/:id/visibility", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  const vis = checkVisibility(await readJson(c));
  if (typeof vis === "string") return fail(c, 400, vis);
  await c.env.DB.prepare("UPDATE events SET visibility = ?, public_at = ? WHERE id = ?").bind(vis.visibility, vis.public_at, event.id).run();
  return c.json({ ok: true, ...vis });
});

// The host sets or removes their own Discord server invite (any time). Empty removes it.
events.post("/events/:id/discord-invite", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  const invite = parseDiscordInvite((await readJson(c)).discord_invite);
  if (invite && typeof invite === "object") return fail(c, 400, invite.error);
  await c.env.DB.prepare("UPDATE events SET discord_invite = ? WHERE id = ?").bind(invite, event.id).run();
  return c.json({ ok: true, discord_invite: invite });
});

// The host sets or removes the event's custom share link (crownedarena.com/<name>, see src/eventlink.ts). Empty removes it.
events.post("/events/:id/division", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  const done = await renameDivision(c.env.DB, event, (await readJson(c)).division);
  if (typeof done === "string") return fail(c, 400, done);
  return c.json({ ok: true, ...done });
});

events.post("/events/:id/slug", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  const slug = parseSlug((await readJson(c)).slug);
  if (slug && typeof slug === "object") return fail(c, 400, slug.error);
  const taken = `crownedarena.com/${slug} is already used by another league or tournament. Pick another name.`;
  if (slug && (await c.env.DB.prepare("SELECT 1 FROM events WHERE slug = ? COLLATE NOCASE AND id != ?").bind(slug, event.id).first()))
    return fail(c, 409, taken);
  try {
    await c.env.DB.prepare("UPDATE events SET slug = ? WHERE id = ?").bind(slug, event.id).run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) return fail(c, 409, taken);
    throw e;
  }
  return c.json({ ok: true, slug });
});

// The host turns "Casters allowed" on or off (any time before the event is finished). Turning it off
// doesn't remove matches already asking for a caster.
events.post("/events/:id/casters-allowed", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.status === "completed") return fail(c, 409, "This event is finished.");
  const body = await readJson(c);
  const on = body.on === true || body.on === 1 || body.on === "1" ? 1 : 0;
  await c.env.DB.prepare("UPDATE events SET casters_allowed = ? WHERE id = ?").bind(on, event.id).run();
  return c.json({ ok: true, casters_allowed: !!on });
});

// The host picks the playoff week of each bracket round (League playoffs: Host tools > Playoff weeks).
// Several rounds can share a week, but a round can't come before a round that feeds it. Works
// before and during the playoffs; matches already drawn move to their round's new week.
events.post("/events/:id/playoff-weeks", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.kind !== "league" || event.playoff_format === "none") return fail(c, 400, "Only leagues with playoffs have playoff weeks.");
  if (event.status === "completed") return fail(c, 409, "This event is finished.");
  const body = await readJson(c);
  const picked = body.weeks && typeof body.weeks === "object" ? (body.weeks as Record<string, unknown>) : null;
  if (!picked) return fail(c, 400, "Pick a playoff week for each round.");
  const problem = checkPlayoffWeeks(event, picked);
  if (problem) return fail(c, 400, problem);
  const rounds = playoffRounds(event, {}).map((r) => ({ ...r, week: Number(picked[r.key] ?? r.default_week) }));
  const json = JSON.stringify(Object.fromEntries(rounds.map((r) => [r.key, r.week])));
  const db = c.env.DB;
  await db.batch([
    db.prepare("UPDATE events SET playoff_weeks = ? WHERE id = ?").bind(json, event.id),
    ...rounds.map((r) =>
      db
        .prepare("UPDATE matches SET week = ? WHERE event_id = ? AND stage = 'playoff' AND (pkey = ?3 OR pkey LIKE ?3 || '-%')")
        .bind(r.week, event.id, r.key),
    ),
  ]);
  return c.json({ ok: true });
});

/** Notifies every signed-up team's owner, captain and coach. */
function notifyLeads(db: D1Database, eventId: number, message: string, link: string) {
  return db
    .prepare(
      `INSERT INTO notifications (user_id, event_id, message, link, created_at)
       SELECT DISTINCT uid, ?1, ?2, ?3, ?4 FROM (
         SELECT t.owner_id AS uid FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
         UNION SELECT t.captain_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
         UNION SELECT t.coach_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1) WHERE uid IS NOT NULL`,
    )
    .bind(eventId, message, link, Date.now());
}

const leagueMatches = async (db: D1Database, eventId: number) =>
  (await db.prepare("SELECT * FROM matches WHERE event_id = ? AND is_bye = 0 AND COALESCE(stage, 'group') != 'playoff'").bind(eventId).all<MatchRow>()).results;

/** How many playoff weeks a league's bracket rounds are spread over (0 without playoffs). */
const playoffWeekCount = (event: EventRow) => (event.playoff_format === "none" ? 0 : Math.max(0, ...playoffRounds(event).map((r) => r.week)));

/** Sign-ups reopened: week 1 goes by the start date again. */
function withoutWeek1(json: string | null) {
  const picks = parseWeekPicks(json);
  if (picks.weeks) delete picks.weeks["1"];
  return storePicks(picks);
}

// Leagues: the host picks when weeks start (Host tools > Week dates), before or after pressing Start. Only the
// weeks that change are sent; the weeks after them follow (see weekdates.ts). After the start, agreed or
// proposed times that no longer fit a match's week are cleared and the teams told. With preview: true
// nothing is saved, it only says how many times would be cleared.
events.post("/events/:id/week-dates", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.kind !== "league") return fail(c, 400, "Only leagues have weeks.");
  if (event.status === "completed") return fail(c, 409, "This event is finished.");
  const body = await readJson(c);
  const db = c.env.DB;
  const started = event.status !== "registration";
  const matches = started ? (await db.prepare("SELECT * FROM matches WHERE event_id = ? AND is_bye = 0").bind(event.id).all<MatchRow>()).results : [];
  const lastWeek = started ? lastLeagueWeek(matches) : (await matchesPerWeekPlan(db, event, null, null)).last_week;
  const next = changeWeekDates(event, lastWeek, playoffWeekCount(event), body);
  if (typeof next === "string") return fail(c, 400, next);

  const outside = matches.filter((m) => {
    if (m.status !== "pending" || m.report_team_id !== null || m.noshow_team_id !== null) return false;
    const w = pickWindow(next, m), old = pickWindow(event, m);
    if (!w || (old && old.start === w.start && old.end === w.end)) return false;
    return [m.sched_at, m.sched_prop_at].some((at) => at !== null && (at < w.start || at >= w.end));
  });
  if (body.preview === true) return c.json({ times_cleared: outside.length });

  const save = await db
    .prepare("UPDATE events SET starts_at = ?, week_starts = ?, playoffs_at = ? WHERE id = ? AND status = ? AND phase IS ? AND week_starts IS ? AND starts_at IS ?")
    .bind(next.starts_at, next.week_starts, next.playoffs_at, event.id, event.status, event.phase, event.week_starts, event.starts_at)
    .run();
  if (!save.meta.changes) return fail(c, 409, "This league changed a moment ago. Refresh and try again.");
  if (!started) return c.json({ ok: true, times_cleared: 0 });

  const now = Date.now();
  const ids = JSON.stringify(outside.map((m) => m.id));
  const link = `/event?id=${event.id}#schedule`;
  const message = `The ${event.name} week dates changed. Check when your matches are played now.`;
  await db.batch([
    db
      .prepare("UPDATE matches SET sched_at = NULL, sched_prop_at = NULL, sched_prop_team = NULL, updated_at = ? WHERE event_id = ? AND status = 'pending' AND id IN (SELECT value FROM json_each(?))")
      .bind(now, event.id, ids),
    notifyLeads(db, event.id, message, link),
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT DISTINCT p.uid, ?1, 'The time for ' || t1.name || ' vs ' || t2.name || ' in ' || ?2 || ' was cleared, because the dates of its week changed. Agree a new time inside the new dates.', '/match?id=' || m.id, ?3
           FROM matches m JOIN teams t1 ON t1.id = m.team1_id JOIN teams t2 ON t2.id = m.team2_id
           JOIN (SELECT id, owner_id AS uid FROM teams UNION SELECT id, captain_id FROM teams UNION SELECT id, coach_id FROM teams) p
             ON p.id IN (m.team1_id, m.team2_id) AND p.uid IS NOT NULL
          WHERE m.event_id = ?1 AND m.id IN (SELECT value FROM json_each(?4))`,
      )
      .bind(event.id, event.name, now, ids),
    eventAlert(db, "news_start", event.id, message, link, false),
  ]);
  return c.json({ ok: true, times_cleared: outside.length });
});

// Tournaments that were started ahead of time: the host sets when matches begin, until the first result.
// (Before the start it's saved with check-in, see checkin.ts.) Matches that were already "ready" wait again.
events.post("/events/:id/start-time", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.kind !== "tournament") return fail(c, 400, "Only tournaments have a start time here.");
  if (event.status !== "in_progress") return fail(c, 409, "This tournament isn't running.");
  const at = Number((await readJson(c)).starts_at);
  const now = Date.now();
  if (!Number.isFinite(at) || at <= now) return fail(c, 400, "Pick a start time in the future.");
  if (at > now + 2 * 365 * 24 * 3600_000) return fail(c, 400, "The start can't be more than 2 years from now.");
  const db = c.env.DB;
  if (await matchesWithResults(db, event.id)) return fail(c, 409, "A match already has a result or report, so the start time can't change now.");
  const next = { ...event, starts_at: at };
  const cfg = parseDays(event.tournament_days);
  if (cfg) {
    const rounds = tournamentRounds(next, await countEntries(db, event.id), cfg);
    const starts = dayStarts(next, Math.max(1, ...rounds.map((r) => r.day)), cfg);
    const bad = starts.findIndex((s, i) => i > 0 && s! <= starts[i - 1]!);
    if (bad > 0) return fail(c, 400, `Day ${bad + 1} would start before Day ${bad}. Move it first, under Tournament days > Dates.`);
  }
  const link = `/event?id=${event.id}`;
  const message = `The start time of ${event.name} changed. Your matches become ready at the new time.`;
  await db.batch([
    db.prepare("UPDATE events SET starts_at = ? WHERE id = ?").bind(at, event.id),
    // Every match is on Day 1 or later, and Day 1 is still to come.
    db.prepare("UPDATE matches SET ready_at = NULL WHERE event_id = ? AND status = 'pending'").bind(event.id),
    notifyLeads(db, event.id, message, link),
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT DISTINCT p.user_id, ?1, ?2, ?3, ?4 FROM event_players p WHERE p.event_id = ?1 AND p.user_id NOT IN (
           SELECT uid FROM (SELECT t.owner_id AS uid FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
             UNION SELECT t.captain_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
             UNION SELECT t.coach_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1) WHERE uid IS NOT NULL)`,
      )
      .bind(event.id, message, link, now),
    eventAlert(db, "news_start", event.id, `**${event.name}** now starts <t:${Math.floor(at / 1000)}:F>.`, link, false),
  ]);
  return c.json({ ok: true });
});

/** Works out Host tools > Matches per week: what it is now, which weeks can change, and what a new number would do. */
async function matchesPerWeekPlan(db: D1Database, event: EventRow, perWeek: number | null, fromWeek: number | null) {
  if (event.status === "registration") {
    // Worked out for a full league (or the teams in so far when there's no limit), since groups aren't drawn yet.
    const teams = event.max_teams || (await countEntries(db, event.id));
    const groupSize = Math.max(2, Math.ceil(teams / Math.max(1, event.groups || 1)));
    const legs = Math.max(1, event.round_robins || 1);
    const rounds = roundsFor(groupSize, legs);
    const now = event.matches_per_week ?? (event.weeks ? Math.ceil(rounds / event.weeks) : 1);
    const n = perWeek ?? now;
    const lastWeek = perWeek === null && !event.matches_per_week ? weekOfRound(rounds, rounds, event) : Math.ceil(rounds / n);
    return { per_week: now, from: 1, from_weeks: [] as number[], current_week: 0, last_week: lastWeek, matches_per_team: (groupSize - 1) * legs, moved: [], times: [] };
  }
  const matches = await leagueMatches(db, event.id);
  const current = currentWeek(event);
  const weeks = event.phase === "playoffs" ? [] : changeableWeeks(matches, current);
  // Next week by default, so teams aren't handed extra matches in a week that's already running.
  const from = fromWeek ?? weeks.find((w) => w > current) ?? weeks[0] ?? 0;
  const now = busiest(matches, from);
  const moved = perWeek && weeks.includes(from) ? repack(matches, perWeek, from) : [];
  const newWeek = new Map(moved.map((x) => [x.match.id, x.week]));
  // Agreed or proposed times that would fall outside the match's new week.
  const times = moved.filter(({ match, week }) => {
    const w = playWindow(event, { ...match, week })!;
    return match.status === "pending" && [match.sched_at, match.sched_prop_at].some((at) => at !== null && (at < w.start || at >= w.end));
  });
  return {
    per_week: now, from, from_weeks: weeks, current_week: current,
    last_week: Math.max(0, ...matches.map((m) => newWeek.get(m.id) ?? m.week ?? m.round)),
    moved, times,
  };
}

const readPerWeek = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_MATCHES_PER_WEEK ? n : null;
};

// Leagues: how many matches each team plays per week. GET is the preview for the Host tools card.
events.get("/events/:id/matches-per-week", requireUser, async (c) => {
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, c.get("user")!, event))) return fail(c, 403, "Only the host or an event admin can see this.");
  if (event.kind !== "league") return fail(c, 400, "Only leagues have matches per week.");
  const from = Number(c.req.query("from"));
  const { moved, times, ...plan } = await matchesPerWeekPlan(c.env.DB, event, readPerWeek(c.req.query("n")), Number.isInteger(from) && from > 0 ? from : null);
  return c.json({ ...plan, moved: moved.length, times_cleared: times.length, max: MAX_MATCHES_PER_WEEK });
});

// Before the start the number is saved for the draw. After it, matches not played yet move to their
// new weeks from the week the host picks; match times that no longer fit are cleared and the teams told.
events.post("/events/:id/matches-per-week", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.kind !== "league") return fail(c, 400, "Only leagues have matches per week.");
  if (event.status === "completed") return fail(c, 409, "This event is finished.");
  const body = await readJson(c);
  const n = readPerWeek(body.matches_per_week);
  if (!n) return fail(c, 400, `Matches per week must be a whole number from 1 to ${MAX_MATCHES_PER_WEEK}.`);
  const db = c.env.DB;
  const save = db.prepare("UPDATE events SET matches_per_week = ?, weeks = NULL WHERE id = ?").bind(n, event.id);
  if (event.status === "registration") {
    await save.run();
    return c.json({ ok: true, moved: 0, times_cleared: 0 });
  }
  const plan = await matchesPerWeekPlan(db, event, n, Number(body.from_week) || null);
  if (!plan.from_weeks.length) return fail(c, 409, "Every league week has been played or has already started, so there are no matches left to move.");
  if (!plan.from_weeks.includes(plan.from)) return fail(c, 409, `The change can't begin in week ${plan.from}. Pick another week.`);
  if (!plan.moved.length) {
    await save.run();
    return c.json({ ok: true, moved: 0, times_cleared: 0 });
  }

  if (event.week_starts)
    await db.prepare("UPDATE events SET week_starts = ? WHERE id = ?").bind(prunePicks(event.week_starts, plan.last_week), event.id).run();
  const now = Date.now();
  const cleared = new Set(plan.times.map((x) => x.match.id));
  const link = `/event?id=${event.id}#schedule`;
  const message = `The ${event.name} schedule changed: from week ${plan.from}, teams play ${n === 1 ? "1 match" : `up to ${n} matches`} a week. Check which week your matches are in now.`;
  const clearedNote = "Its week changed, so the match time was cleared. Agree a new time inside the new week.";
  await db.batch([
    save,
    db
      .prepare(
        `UPDATE matches SET week = (SELECT json_extract(j.value, '$.week') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = matches.id), updated_at = ?2
          WHERE event_id = ?3 AND id IN (SELECT json_extract(value, '$.id') FROM json_each(?1))`,
      )
      .bind(JSON.stringify(plan.moved.map((x) => ({ id: x.match.id, week: x.week }))), now, event.id),
    db
      .prepare("UPDATE matches SET sched_at = NULL, sched_prop_at = NULL, sched_prop_team = NULL WHERE event_id = ? AND status = 'pending' AND id IN (SELECT value FROM json_each(?))")
      .bind(event.id, JSON.stringify([...cleared])),
    notifyLeads(db, event.id, message, link),
    // One statement for every match that lost its time, so a big league stays within D1's limits.
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT DISTINCT p.uid, ?1, t1.name || ' vs ' || t2.name || ' in ' || ?2 || ' is now in week ' || m.week || '. ' || ?3, '/match?id=' || m.id, ?4
           FROM matches m JOIN teams t1 ON t1.id = m.team1_id JOIN teams t2 ON t2.id = m.team2_id
           JOIN (SELECT id, owner_id AS uid FROM teams UNION SELECT id, captain_id FROM teams UNION SELECT id, coach_id FROM teams) p
             ON p.id IN (m.team1_id, m.team2_id) AND p.uid IS NOT NULL
          WHERE m.event_id = ?1 AND m.id IN (SELECT value FROM json_each(?5))`,
      )
      .bind(event.id, event.name, clearedNote, now, JSON.stringify([...cleared])),
    eventAlert(db, "news_start", event.id, message, link, false),
  ]);
  return c.json({ ok: true, moved: plan.moved.length, times_cleared: cleared.size });
});

/** Works out Host tools > Playing each other: what `times` would do to the schedule, and why it can't be saved (if so). */
async function roundRobinPlan(db: D1Database, event: EventRow, times: number) {
  const was = Math.max(1, event.round_robins || 1);
  const matches = event.status === "registration" ? [] : await leagueMatches(db, event.id);
  if (!matches.length) {
    const teams = event.max_teams || (await countEntries(db, event.id));
    const groupSize = Math.max(2, Math.ceil(teams / Math.max(1, event.groups || 1)));
    const rounds = roundsFor(groupSize, times);
    return { was, per_week: null, matches_per_team: (groupSize - 1) * times, last_week: weekOfRound(rounds, rounds, event), added: [], removed: [], problem: null, ends_league_play: false };
  }
  const perWeek = event.matches_per_week ?? busiest(matches, 1);
  const { added, removed, played } = changeLegs(matches, was, times, perWeek, currentWeek(event));
  const gone = new Set(removed.map((m) => m.id));
  const left = matches.filter((m) => !gone.has(m.id));
  const perTeam = new Map<number, number>();
  for (const m of [...left, ...added]) for (const t of [m.team1_id, m.team2_id]) if (t) perTeam.set(t, (perTeam.get(t) ?? 0) + 1);
  return {
    was, per_week: perWeek, added, removed,
    matches_per_team: Math.max(0, ...perTeam.values()),
    last_week: Math.max(lastLeagueWeek(left), ...added.map((m) => m.week)),
    problem: played
      ? `${played} of the matches this would take off already ${played === 1 ? "has" : "have"} a result or report, so teams can't play each other fewer times now.`
      : left.length + added.length > MAX_LEAGUE_MATCHES
        ? `That would make ${left.length + added.length} matches, more than the ${MAX_LEAGUE_MATCHES} a league can hold.`
        : null,
    // Every match left has a result: the playoffs are drawn (or the league finishes) straight away.
    ends_league_play: removed.length > 0 && left.every((m) => m.status === "completed"),
  };
}

const readTimes = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_ROUND_ROBINS ? n : null;
};

// Leagues: how many times the teams in a group play each other. GET is the preview for the Host tools card.
events.get("/events/:id/round-robins", requireUser, async (c) => {
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, c.get("user")!, event))) return fail(c, 403, "Only the host or an event admin can see this.");
  if (event.kind !== "league") return fail(c, 400, "Only leagues have this setting.");
  const { added, removed, ...plan } = await roundRobinPlan(c.env.DB, event, readTimes(c.req.query("n")) ?? Math.max(1, event.round_robins || 1));
  return c.json({ ...plan, added: added.length, removed: removed.length, times_removed: removed.filter((m) => m.sched_at !== null).length });
});

// Before the start the number is saved for the draw. After it (until the playoffs are drawn) matches are
// added after each group's last round, or the last round robins come off while none of them has a result.
events.post("/events/:id/round-robins", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.kind !== "league") return fail(c, 400, "Only leagues have this setting.");
  if (event.status === "completed") return fail(c, 409, "This event is finished.");
  if (event.phase === "playoffs") return fail(c, 409, "The playoffs have been drawn, so league play can't change anymore.");
  const times = readTimes((await readJson(c)).round_robins);
  if (!times) return fail(c, 400, `Teams can play each other 1 to ${MAX_ROUND_ROBINS} times.`);
  const db = c.env.DB;
  const plan = await roundRobinPlan(db, event, times);
  if (plan.problem) return fail(c, 409, plan.problem);
  if (times === plan.was) return c.json({ ok: true, added: 0, removed: 0 });

  // Claim the change, so two saves at once can't add the same matches twice. Once the league has started,
  // its length comes from the schedule, so a planned number of weeks no longer applies.
  const claim = await db
    .prepare(
      `UPDATE events SET round_robins = ?1, weeks = CASE WHEN ?2 IS NULL THEN weeks END, matches_per_week = COALESCE(?2, matches_per_week)
        WHERE id = ?3 AND round_robins = ?4 AND status = ?5 AND phase IS NOT 'playoffs'`,
    )
    .bind(times, plan.per_week, event.id, event.round_robins, event.status)
    .run();
  if (!claim.meta.changes) return fail(c, 409, "This league changed a moment ago. Refresh and try again.");
  if (event.status === "registration") return c.json({ ok: true, added: 0, removed: 0 });

  if (event.week_starts)
    await db.prepare("UPDATE events SET week_starts = ? WHERE id = ?").bind(prunePicks(event.week_starts, plan.last_week), event.id).run();
  const often = times === 1 ? "once" : times === 2 ? "twice" : `${times} times`;
  const message = `The ${event.name} schedule changed: teams in a group now play each other ${often}. ${
    plan.added.length ? "New matches were added after the ones you already had." : "The extra matches at the end were taken off."}`;
  const link = `/event?id=${event.id}#schedule`;
  await db.batch([
    ...(plan.added.length ? [insertMatches(db, event.id, Date.now(), plan.added.map((m) => ({ ...m, stage: "group" as const })))] : []),
    // Line-up changes, chats and casts of a removed match go with it.
    db.prepare("DELETE FROM matches WHERE event_id = ? AND id IN (SELECT value FROM json_each(?))").bind(event.id, JSON.stringify(plan.removed.map((m) => m.id))),
    notifyLeads(db, event.id, message, link),
    eventAlert(db, "news_start", event.id, message, link, false),
  ]);
  if (plan.added.length) await markReady(db, event);
  if (plan.ends_league_play) await refreshLeagueStatus(c, event.id);
  return c.json({ ok: true, added: plan.added.length, removed: plan.removed.length });
});

/**
 * How many entries a tournament's day plan is worked out for: the entries in the bracket once it
 * has started; before that the sign-ups so far, or the most allowed (up to 64) while fewer than 2.
 */
export function daysTeamCount(event: { status: string; max_teams: number }, signedUp: number) {
  if (event.status !== "registration" || signedUp >= 2) return Math.max(2, signedUp);
  return Math.max(2, Math.min(event.max_teams || 2, 64));
}

async function countEntries(db: D1Database, eventId: number) {
  return (await db.prepare("SELECT COUNT(*) AS n FROM event_teams WHERE event_id = ?").bind(eventId).first<{ n: number }>())?.n ?? 0;
}

// Tournaments over several days (Host tools > Tournament days). body: { on: false } turns days off
// (the whole bracket is one day again); otherwise { per_day, rounds: { key: day }, starts: { day: ms } }.
// A round can't be on an earlier day than a round that feeds it. Works before and during the
// tournament; matches already ready stay ready.
events.post("/events/:id/tournament-days", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.kind !== "tournament") return fail(c, 400, "Only tournaments are played over days.");
  if (event.status === "completed") return fail(c, 409, "This event is finished.");
  const body = await readJson(c);
  const db = c.env.DB;
  if (body.on === false || body.on === 0 || body.on === "0") {
    await db.prepare("UPDATE events SET tournament_days = NULL WHERE id = ?").bind(event.id).run();
    if (event.status === "in_progress") await markReady(db, { ...event, tournament_days: null });
    return c.json({ ok: true });
  }
  const cfg = checkDays(event, daysTeamCount(event, await countEntries(db, event.id)), body);
  if (typeof cfg === "string") return fail(c, 400, cfg);
  const json = JSON.stringify(cfg);
  await db.prepare("UPDATE events SET tournament_days = ? WHERE id = ?").bind(json, event.id).run();
  // A round moved to a day that has already started becomes ready now.
  if (event.status === "in_progress") await markReady(db, { ...event, tournament_days: json });
  return c.json({ ok: true });
});

type MatchInsert = Partial<Omit<MatchRow, "id" | "event_id">> & Pick<MatchRow, "round" | "slot">;

/** One INSERT for any number of matches (the rows travel as a single JSON value). */
function insertMatches(db: D1Database, eventId: number, now: number, rows: MatchInsert[]) {
  const cols = ["round", "slot", "team1_id", "team2_id", "winner_id", "is_bye", "status", "stage", "group_no", "week", "pkey", "bracket", "bround", "label", "team1_src", "team2_src"] as const;
  const data = rows.map((r) => Object.fromEntries(cols.map((k) => [k, r[k] ?? (k === "is_bye" ? 0 : k === "status" ? "pending" : null)])));
  return db
    .prepare(
      `INSERT INTO matches (event_id, updated_at, ${cols.join(", ")})
       SELECT ?1, ?2, ${cols.map((k) => `json_extract(j.value, '$.${k}')`).join(", ")} FROM json_each(?3) j`,
    )
    .bind(eventId, now, JSON.stringify(data));
}

/**
 * Deals the (already shuffled) teams into the league's groups and builds each group's schedule.
 * Group round r is stored as the match's round; week spreads the rounds over the planned weeks.
 */
export function splitIntoGroups(
  event: Pick<EventRow, "groups" | "weeks" | "matches_per_week" | "playoff_format" | "playoff_wb_per_group" | "playoff_lb_per_group" | "round_robins">,
  seeded: number[],
  picked?: Map<number, number>,
) {
  const g = Math.max(1, event.groups || 1);
  const playoffTeams = event.playoff_format === "none" ? 0 : event.playoff_wb_per_group + event.playoff_lb_per_group;
  const need = Math.max(2, playoffTeams);
  if (seeded.length < g * need)
    return `${g === 1 ? "The league" : `Each of the ${g} groups`} needs at least ${need} teams${playoffTeams ? " to fill the playoff spots" : ""}, so at least ${g * need} teams must sign up. ${seeded.length} have.`;
  const groupOf = picked ? manualGroups(seeded, g, picked) : seeded.map((_, i) => (i % g) + 1);
  if (picked) {
    const short = Array.from({ length: g }, (_, i) => i + 1)
      .map((grp) => ({ grp, n: groupOf.filter((x) => x === grp).length }))
      .filter((x) => x.n < need);
    if (short.length)
      return `Every group needs at least ${need} teams${playoffTeams ? " to fill the playoff spots" : ""}. ${short.map((x) => `Group ${x.grp} has ${x.n}`).join(", ")}. Move teams on the Teams tab.`;
  }
  const plan: (NewMatch & { group_no: number; week: number })[] = [];
  const slotInRound = new Map<number, number>();
  for (let grp = 1; grp <= g; grp++) {
    const members = seeded.filter((_, i) => groupOf[i] === grp);
    // Play everyone once per round robin; later round robins swap who is listed first.
    const legs = Math.max(1, Math.min(MAX_ROUND_ROBINS, event.round_robins || 1));
    const base = leagueSchedule(members);
    const perLeg = members.length % 2 ? members.length : members.length - 1;
    const rounds = perLeg * legs;
    const games = Array.from({ length: legs }, (_, leg) =>
      base.map((m) => ({ ...m, round: m.round + leg * perLeg, ...(leg % 2 ? { team1: m.team2, team2: m.team1 } : {}) })),
    ).flat();
    for (const m of games) {
      const slot = slotInRound.get(m.round) ?? 0;
      slotInRound.set(m.round, slot + 1);
      const week = weekOfRound(m.round, rounds, event);
      plan.push({ ...m, slot, group_no: grp, week });
    }
  }
  if (plan.length > MAX_LEAGUE_MATCHES)
    return `That would make ${plan.length} matches, more than the ${MAX_LEAGUE_MATCHES} a league can hold. Add more groups so each group is smaller.`;
  return { plan, groupOf };
}

/**
 * Groups picked by the host (leagues with group_mode 'manual'). `seeded` is already shuffled; teams the
 * host didn't place (or placed in a group that no longer exists) go, in that random order, into
 * whichever group has the fewest teams at that moment.
 */
export function manualGroups(seeded: number[], g: number, picked: Map<number, number>) {
  const size = new Array(g + 1).fill(0);
  const groupOf = seeded.map((team) => {
    const grp = picked.get(team);
    if (grp && grp >= 1 && grp <= g) { size[grp]++; return grp; }
    return 0;
  });
  return groupOf.map((grp) => {
    if (grp) return grp;
    let best = 1;
    for (let i = 2; i <= g; i++) if (size[i] < size[best]) best = i;
    size[best]++;
    return best;
  });
}

// ---- Organizer closes sign-ups and generates the schedule or bracket ----
events.post("/events/:id/start", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can start the event.");
  if (event.status !== "registration") return fail(c, 409, "This event has already started.");
  const db = c.env.DB;
  const rows = await db.prepare("SELECT team_id, group_no FROM event_teams WHERE event_id = ?").bind(event.id).all<{ team_id: number; group_no: number | null }>();
  if (rows.results.length < 2) return fail(c, 409, "At least 2 teams need to sign up before you can start.");
  // Tournaments with check-in: only checked-in teams play; the rest are dropped once the start goes through.
  const checked = await checkinForStart(db, event);
  if (checked && "error" in checked) return fail(c, 409, checked.error!);

  // Seeds are drawn at random.
  const seeded = shuffle(checked ? checked.keep : rows.results.map((r) => r.team_id));
  const now = Date.now();
  let plan: (NewMatch & { group_no?: number; week?: number })[];
  let groupOf: number[] = [];
  if (event.kind === "league") {
    // Manual groups: the host's picks (Teams tab); random: dealt round the groups.
    const picked = event.group_mode === "manual"
      ? new Map(rows.results.filter((r) => r.group_no).map((r) => [r.team_id, r.group_no!] as [number, number]))
      : undefined;
    const split = splitIntoGroups(event, seeded, picked);
    if (typeof split === "string") return fail(c, 409, split);
    ({ plan, groupOf } = split);
  } else if (event.playoff_format === "double") {
    // Double-elimination tournaments use the same bracket engine as league playoffs.
    plan = [];
  } else {
    plan = tournamentBracket(seeded);
  }

  // Only start if nobody else started it a moment ago.
  const claim = await db
    .prepare(
      `UPDATE events SET status = 'in_progress', started_at = ?, phase = ${event.kind === "league" ? "'group'" : event.playoff_format === "double" ? "'playoffs'" : "NULL"}
        WHERE id = ? AND status = 'registration'`,
    )
    .bind(now, event.id)
    .run();
  if (!claim.meta.changes) return fail(c, 409, "This event has already started.");
  if (checked) await dropUnchecked(db, event, checked.drop);
  await closePendingSignups(db, event);

  // Everything goes in as two statements (seeds, then matches) however big the league is.
  const seeds = seeded.map((team, i) => ({ team, seed: i + 1, group: groupOf[i] ?? null }));
  await db.batch([
    db
      .prepare(
        `UPDATE event_teams
            SET seed = (SELECT json_extract(j.value, '$.seed') FROM json_each(?1) j WHERE json_extract(j.value, '$.team') = event_teams.team_id),
                group_no = (SELECT json_extract(j.value, '$.group') FROM json_each(?1) j WHERE json_extract(j.value, '$.team') = event_teams.team_id)
          WHERE event_id = ?2`,
      )
      .bind(JSON.stringify(seeds), event.id),
    insertMatches(
      db,
      event.id,
      now,
      plan.map((m) => ({
        round: m.round, slot: m.slot, team1_id: m.team1, team2_id: m.team2, winner_id: m.winner,
        is_bye: m.is_bye ? 1 : 0, status: m.is_bye ? "completed" : "pending",
        stage: event.kind === "league" ? "group" : null, group_no: m.group_no ?? null, week: m.week ?? null,
      })),
    ),
  ]);
  if (event.kind === "tournament" && event.playoff_format === "double")
    await insertPlayoffPlan(db, event.id, doubleElimination(seeded, [], !!event.playoff_reset)).run();
  // Dates picked for weeks this schedule turned out not to have are dropped.
  if (event.week_starts)
    await db.prepare("UPDATE events SET week_starts = ? WHERE id = ?").bind(prunePicks(event.week_starts, Math.max(1, ...plan.map((m) => m.week ?? 1))), event.id).run();
  await markReady(db, { ...event, status: "in_progress", started_at: now });
  // Started ahead of the start date: say when play begins (Discord shows it in each reader's time zone).
  const begins = event.starts_at && event.starts_at > now ? ` ${event.kind === "league" ? "Week 1 starts" : "Matches start"} <t:${Math.floor(event.starts_at / 1000)}:F>.` : "";
  await eventAlert(
    db, "news_start", event.id,
    `**${event.name}** has started with ${seeded.length} ${event.kind === "tournament" && event.team_size === 1 ? "players" : "teams"}${checked?.drop.length ? ` (${checked.drop.length} dropped for not checking in)` : ""}. ${event.kind === "league" ? "The schedule is up." : "The bracket is up."}${begins}`,
    `/event?id=${event.id}`, false,
  ).run();
  return c.json({ ok: true, dropped: checked?.drop.length ?? 0 });
});

/** League or tournament matches that already have a result, a score report, a no-show or stats (byes don't count). */
async function matchesWithResults(db: D1Database, eventId: number) {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM matches WHERE event_id = ? AND is_bye = 0
          AND (status = 'completed' OR winner_id IS NOT NULL OR report_team_id IS NOT NULL OR noshow_team_id IS NOT NULL
               OR forfeit_team_id IS NOT NULL OR stats_status IS NOT NULL)`,
    )
    .bind(eventId)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

// ---- Host changes the team count (and a league's number of groups) ----
// Before the start it just saves the new numbers. After the start, while no match has a result yet,
// it takes the schedule or bracket down and reopens sign-ups: every team already in stays in, new
// teams can join, and when the host starts again the groups, seeds and matches are drawn again.
events.post("/events/:id/size", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change this.");
  if (event.status === "completed") return fail(c, 409, "This event is finished.");
  const body = await readJson(c);
  const db = c.env.DB;
  const word = event.kind === "tournament" && event.team_size === 1 ? "players" : "teams";
  const maxTeams = Number(body.max_teams);
  const { min } = LIMITS[event.kind as "league" | "tournament"];
  if (!Number.isSafeInteger(maxTeams) || maxTeams < min) return fail(c, 400, `Enter how many ${word} can join (at least ${min}).`);
  const signedUp = await countEntries(db, event.id);
  if (maxTeams < signedUp)
    return fail(c, 400, `${signedUp} ${word} are already in, so the limit can't be lower than ${signedUp}. Take ${word} out on the Teams tab first.`);
  let groups = event.groups || 1;
  if (event.kind === "league") {
    const league = checkLeagueOptions(
      {
        groups: body.groups ?? groups, weeks: event.weeks, round_robins: event.round_robins, playoff_format: event.playoff_format,
        playoff_wb_per_group: event.playoff_wb_per_group, playoff_lb_per_group: event.playoff_lb_per_group, playoff_reset: event.playoff_reset,
      },
      maxTeams,
    );
    if (typeof league === "string") return fail(c, 400, league);
    groups = league.groups;
  }
  const groupsChanged = event.kind === "league" && groups !== (event.groups || 1);
  if (maxTeams === event.max_teams && !groupsChanged && event.status === "registration") return c.json({ ok: true, reopened: false });

  const sizeUpdate = db
    .prepare(`UPDATE events SET max_teams = ?, groups = ?${groupsChanged ? ", playoff_weeks = NULL" : ""} WHERE id = ?`)
    .bind(maxTeams, groups, event.id);
  // Manual groups: picks for groups that no longer exist are cleared (those teams are unplaced again).
  const dropPicks = db.prepare("UPDATE event_teams SET group_no = NULL WHERE event_id = ? AND group_no > ?").bind(event.id, groups);
  if (event.status === "registration") {
    await db.batch([sizeUpdate, dropPicks]);
    return c.json({ ok: true, reopened: false });
  }

  // Started: only while nothing has been played, because redrawing would throw results away.
  const played = await matchesWithResults(db, event.id);
  if (played)
    return fail(c, 409, `${played} match${played === 1 ? " already has" : "es already have"} a result or score report, so the ${event.kind === "league" ? "groups and schedule" : "bracket"} can't be drawn again. You can only change this before any match is played.`);
  if (event.series_id) {
    const open = await db
      .prepare("SELECT series_season FROM events WHERE series_id = ? AND status = 'registration' AND id != ? LIMIT 1")
      .bind(event.series_id, event.id)
      .first<{ series_season: number }>();
    if (open) return fail(c, 409, `Season ${open.series_season} of this series is already open for sign-ups, and only one season can be open at a time.`);
  }
  const reopen = await db
    .prepare("UPDATE events SET status = 'registration', started_at = NULL, phase = NULL, playoffs_at = NULL, week_starts = ? WHERE id = ? AND status = 'in_progress'")
    .bind(withoutWeek1(event.week_starts), event.id)
    .run();
  if (!reopen.meta.changes) return fail(c, 409, "This event changed a moment ago. Refresh and try again.");
  const inEvent = "match_id IN (SELECT id FROM matches WHERE event_id = ?)";
  const message = `${event.name} has reopened for sign-ups so more ${word} can join (up to ${maxTeams}${event.kind === "league" && groups > 1 ? `, in ${groups} groups` : ""}). You're still in. The ${event.kind === "league" ? "groups and schedule are" : "bracket is"} drawn again when the host starts it.`;
  const link = `/event?id=${event.id}`;
  await db.batch([
    sizeUpdate,
    db.prepare(`DELETE FROM match_subs WHERE ${inEvent}`).bind(event.id),
    db.prepare(`DELETE FROM match_players WHERE ${inEvent}`).bind(event.id),
    ...clearStats(db, inEvent, event.id),
    db.prepare(`DELETE FROM match_stat_shots WHERE ${inEvent}`).bind(event.id),
    db.prepare("DELETE FROM matches WHERE event_id = ?").bind(event.id),
    // Manual groups keep the host's picks (for groups that still exist); random groups are drawn again.
    db.prepare("UPDATE event_teams SET seed = NULL, playoff_seed = NULL, group_no = CASE WHEN ?3 = 'manual' AND group_no <= ?2 THEN group_no END WHERE event_id = ?1")
      .bind(event.id, groups, event.group_mode),
    // Tell everyone in: team owners, captains, coaches, 1v1 players and picked tournament players.
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT DISTINCT uid, ?1, ?2, ?3, ?4 FROM (
           SELECT t.owner_id AS uid FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
           UNION SELECT t.captain_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
           UNION SELECT t.coach_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
           UNION SELECT t.solo_user_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
           UNION SELECT user_id FROM event_players WHERE event_id = ?1) WHERE uid IS NOT NULL`,
      )
      .bind(event.id, message, link, Date.now()),
    eventAlert(db, "news_start", event.id, `**${event.name}** has reopened for sign-ups: room for up to ${maxTeams} ${word}${event.kind === "league" && groups > 1 ? ` in ${groups} groups` : ""}.`, link, false),
  ]);
  return c.json({ ok: true, reopened: true });
});

// ---- Match results ----
// Captains of the two teams in a match report its score. The first report waits for the other
// captain to confirm it; if they report a different score instead, the match is flagged as
// disputed. The host (organizer) or an admin can enter, correct or clear any result.

// A score report (or a result) also closes any no-show report, and clears an old forfeit.
export const CLEAR_REPORT =
  "report_team_id = NULL, report_score1 = NULL, report_score2 = NULL, report_at = NULL, counter_score1 = NULL, counter_score2 = NULL, disputed = 0, report_maps = NULL, counter_maps = NULL, " +
  "noshow_team_id = NULL, noshow_at = NULL, noshow_deadline = NULL, noshow_disputed = 0, forfeit_team_id = NULL";
/**
 * Team A/B, the map veto and the agreed match time belong to the two teams in a match; they start
 * over if a team changes (ready_at too, so the new pairing gets its own "match ready" notice).
 */
const CLEAR_SETUP = "team_a_id = NULL, ab_how = NULL, veto = NULL, ready_at = NULL, sched_at = NULL, sched_prop_at = NULL, sched_prop_team = NULL";

export class ResultError extends Error {
  constructor(public status: 400 | 403 | 404 | 409, message: string) {
    super(message);
  }
}

export async function loadMatch(c: Context<AppEnv>) {
  const matchId = idParam(c, "id");
  const db = c.env.DB;
  const match = matchId ? await db.prepare("SELECT * FROM matches WHERE id = ?").bind(matchId).first<MatchRow>() : null;
  if (!match) throw new ResultError(404, "Match not found.");
  const event = await getEvent(c, match.event_id);
  if (!event) throw new ResultError(404, "Event not found.");
  return { match, event };
}

/** The series length for a match: the grand final (or a single-elimination playoff final) can be longer. */
export function bestOfFor(event: Pick<EventRow, "best_of" | "final_best_of">, match: Pick<MatchRow, "stage" | "bracket" | "label">) {
  const isFinal = match.stage === "playoff" && (match.bracket === "GF" || match.label === "Final");
  return isFinal && event.final_best_of ? event.final_best_of : event.best_of;
}

/**
 * Map-by-map scores ([team1, team2] for each map played, in order). Each map needs a winner, and
 * the series must end on the map where one team reaches the wins it needs (3 in a best of 5), so
 * maps after that can't have scores. Returns the series score and the maps.
 */
export function checkMaps(event: EventRow, match: MatchRow, raw: unknown) {
  const bestOf = bestOfFor(event, match);
  const toWin = Math.ceil(bestOf / 2);
  if (!Array.isArray(raw) || !raw.length) throw new ResultError(400, "Enter the score for each map played.");
  const maps = raw.map((m, i) => {
    const pair = Array.isArray(m) ? m.map(Number) : [];
    if (pair.length !== 2 || !pair.every((x) => Number.isInteger(x) && x >= 0 && x <= 9999))
      throw new ResultError(400, `Map ${i + 1}: enter both teams' scores as whole numbers.`);
    if (pair[0] === pair[1]) throw new ResultError(400, `Map ${i + 1} can't be a tie. One team has to win each map.`);
    return pair as [number, number];
  });
  let w1 = 0;
  let w2 = 0;
  maps.forEach(([a, b], i) => {
    if (w1 === toWin || w2 === toWin) throw new ResultError(400, `The series was already over after map ${i}, so only ${i} maps count.`);
    if (a > b) w1++;
    else w2++;
  });
  if (w1 !== toWin && w2 !== toWin)
    throw new ResultError(400, `This is a best of ${bestOf}, so keep entering maps until a team has won ${toWin}.`);
  return { s1: w1, s2: w2, maps };
}

/** A reported or entered score: map by map (body.maps) or just the series score (score1, score2). */
function readScore(event: EventRow, match: MatchRow, body: Record<string, unknown>) {
  if (body.maps !== undefined && body.maps !== null) return checkMaps(event, match, body.maps);
  const [s1, s2] = checkScore(event, match, body);
  return { s1, s2, maps: null as [number, number][] | null };
}

/** Checks a score is a valid finished series for this match, e.g. 3-1 in a best of 5. */
function checkScore(event: EventRow, match: MatchRow, body: Record<string, unknown>) {
  const s1 = Number(body.score1);
  const s2 = Number(body.score2);
  const bestOf = bestOfFor(event, match);
  const toWin = Math.ceil(bestOf / 2);
  if (![s1, s2].every((s) => Number.isInteger(s) && s >= 0 && s <= bestOf))
    throw new ResultError(400, `Scores must be whole numbers from 0 to ${bestOf}.`);
  if (s1 === s2) throw new ResultError(400, "Matches can't end in a tie. Enter the maps each team won.");
  if (Math.max(s1, s2) !== toWin || s1 + s2 > bestOf)
    throw new ResultError(400, `This is a best of ${bestOf}, so the winner needs exactly ${toWin} map${toWin === 1 ? "" : "s"}.`);
  return [s1, s2] as const;
}

function checkPlayable(event: EventRow, match: MatchRow) {
  if (event.status === "registration") throw new ResultError(409, "The event hasn't started yet.");
  if (match.is_bye) throw new ResultError(400, "This is a bye. There's no score to enter.");
  if (match.team1_id === null || match.team2_id === null) throw new ResultError(400, "Both teams aren't known yet for this match.");
}

/** Records the final score, moves the winner on (tournaments and playoffs) and updates the event status. */
export async function applyResult(c: Context<AppEnv>, event: EventRow, match: MatchRow, s1: number, s2: number) {
  const db = c.env.DB;
  const winner = s1 > s2 ? match.team1_id : match.team2_id;
  const now = Date.now();
  if (match.stage === "playoff") return changePlayoffResult(c, event, match, { s1, s2, winner });
  const statements = [
    ...(await unlockGroupStage(c, event, match)),
    db
      .prepare(`UPDATE matches SET score1 = ?, score2 = ?, winner_id = ?, status = 'completed', updated_at = ?, ${CLEAR_REPORT} WHERE id = ?`)
      .bind(s1, s2, winner, now, match.id),
  ];
  if (event.kind === "tournament") {
    const next = await db
      .prepare("SELECT * FROM matches WHERE event_id = ? AND round = ? AND slot = ?")
      .bind(event.id, match.round + 1, Math.floor(match.slot / 2))
      .first<MatchRow>();
    if (next) {
      if (next.status === "completed" && winner !== match.winner_id)
        throw new ResultError(409, "The winner has already played their next match. Clear that result first.");
      const column = match.slot % 2 === 0 ? "team1_id" : "team2_id";
      const changed = (match.slot % 2 === 0 ? next.team1_id : next.team2_id) !== winner;
      statements.push(
        db.prepare(`UPDATE matches SET ${column} = ?, updated_at = ?${changed ? `, ${CLEAR_SETUP}` : ""} WHERE id = ?`).bind(winner, now, next.id),
      );
    } else {
      // That was the final.
      statements.push(db.prepare("UPDATE events SET status = 'completed', champion_id = ? WHERE id = ?").bind(winner, event.id));
    }
    await db.batch(statements);
  } else {
    await db.batch(statements);
    await refreshLeagueStatus(c, event.id);
  }
}

/**
 * League results can change after the playoffs are drawn only while no playoff game has been
 * played or reported; the draw is then thrown away and made again once league play is complete.
 */
async function unlockGroupStage(c: Context<AppEnv>, event: EventRow, match: MatchRow) {
  if (event.kind !== "league" || match.stage === "playoff" || event.phase !== "playoffs") return [];
  const db = c.env.DB;
  const played = await db
    .prepare("SELECT 1 AS x FROM matches WHERE event_id = ? AND stage = 'playoff' AND is_bye = 0 AND (status = 'completed' OR report_team_id IS NOT NULL) LIMIT 1")
    .bind(event.id)
    .first();
  if (played)
    throw new ResultError(409, "The playoffs have started, so league results are locked. Clear the playoff results first if this one is wrong.");
  return [
    db.prepare("DELETE FROM match_subs WHERE match_id IN (SELECT id FROM matches WHERE event_id = ? AND stage = 'playoff')").bind(event.id),
    db.prepare("DELETE FROM match_players WHERE match_id IN (SELECT id FROM matches WHERE event_id = ? AND stage = 'playoff')").bind(event.id),
    ...clearStats(db, "match_id IN (SELECT id FROM matches WHERE event_id = ? AND stage = 'playoff')", event.id),
    db.prepare("DELETE FROM match_stat_shots WHERE match_id IN (SELECT id FROM matches WHERE event_id = ? AND stage = 'playoff')").bind(event.id),
    db.prepare("DELETE FROM matches WHERE event_id = ? AND stage = 'playoff'").bind(event.id),
    db.prepare("UPDATE events SET phase = 'group' WHERE id = ?").bind(event.id),
  ];
}

/**
 * Sets (result) or clears (null) a playoff match, then moves teams through the bracket: later
 * matches that depended on it are emptied and filled in again from the new result.
 */
async function changePlayoffResult(
  c: Context<AppEnv>,
  event: EventRow,
  match: MatchRow,
  result: { s1: number; s2: number; winner: number | null } | null,
) {
  const db = c.env.DB;
  const rows = await db.prepare("SELECT * FROM matches WHERE event_id = ? AND stage = 'playoff'").bind(event.id).all<MatchRow>();
  const all = rows.results;
  const me = all.find((m) => m.id === match.id)!;
  const key = (m: MatchRow) => JSON.stringify([m.team1_id, m.team2_id, m.status, m.winner_id, m.is_bye]);
  const before = new Map(all.map((m) => [m.id, { key: key(m), teams: `${m.team1_id}:${m.team2_id}` }]));
  const deps = dependents(all as unknown as PMatch[], me.pkey!) as unknown as MatchRow[];
  // A new score with the same winner (and so the same loser) doesn't move anyone.
  const moves = !(result && me.status === "completed" && result.winner === me.winner_id);
  if (moves && deps.some((d) => d.status === "completed" && !d.is_bye))
    throw new ResultError(409, "A later playoff match already has a result that depends on this one. Clear that result first.");

  me.score1 = result?.s1 ?? null;
  me.score2 = result?.s2 ?? null;
  me.winner_id = result?.winner ?? null;
  me.status = result ? "completed" : "pending";
  if (moves) {
    for (const d of deps) {
      if (d.team1_src) d.team1_id = null;
      if (d.team2_src) d.team2_id = null;
      d.status = "pending";
      d.winner_id = null;
      d.is_bye = 0;
      d.score1 = null;
      d.score2 = null;
    }
    resolvePlayoffs(all as unknown as PMatch[]);
  }

  const now = Date.now();
  const statements = [
    db
      .prepare(`UPDATE matches SET score1 = ?, score2 = ?, winner_id = ?, status = ?, updated_at = ?, ${CLEAR_REPORT} WHERE id = ?`)
      .bind(me.score1, me.score2, me.winner_id, me.status, now, me.id),
  ];
  for (const m of all) {
    const was = before.get(m.id)!;
    if (m === me || was.key === key(m)) continue;
    const teamsChanged = was.teams !== `${m.team1_id}:${m.team2_id}`;
    statements.push(
      db
        .prepare(
          `UPDATE matches SET team1_id = ?, team2_id = ?, status = ?, winner_id = ?, is_bye = ?, score1 = ?, score2 = ?, updated_at = ?
           ${teamsChanged ? `, ${CLEAR_REPORT}, ${CLEAR_SETUP}` : ""} WHERE id = ?`,
        )
        .bind(m.team1_id, m.team2_id, m.status, m.winner_id, m.is_bye, m.score1, m.score2, now, m.id),
    );
  }
  const last = finalMatch(all as unknown as PMatch[]);
  const done = last?.status === "completed";
  statements.push(
    db
      .prepare("UPDATE events SET status = ?, champion_id = ? WHERE id = ?")
      .bind(done ? "completed" : "in_progress", done ? last!.winner_id : null, event.id),
  );
  await db.batch(statements);
}

export function handle(fn: (c: Context<AppEnv>) => Promise<Response>) {
  return async (c: Context<AppEnv>) => {
    try {
      return await fn(c);
    } catch (err) {
      if (err instanceof ResultError) return fail(c, err.status, err.message);
      throw err;
    }
  };
}

/** Settling scores must be neutral: nobody on either team in the match can set or clear its result. */
export async function checkNeutral(c: Context<AppEnv>, match: MatchRow) {
  const user = c.get("user")!;
  const r = await c.env.DB.prepare(
    `SELECT 1 AS x FROM team_members WHERE user_id = ?1 AND team_id IN (?2, ?3)
     UNION SELECT 1 FROM teams WHERE solo_user_id = ?1 AND id IN (?2, ?3)`,
  )
    .bind(user.id, match.team1_id ?? 0, match.team2_id ?? 0)
    .first();
  if (r)
    throw new ResultError(403, "You play for one of these teams, so a neutral host or event admin has to set this score.");
}

// Host or admin enters (or corrects) a result. This also settles any captain reports or dispute.
events.post(
  "/matches/:id/result",
  requireUser,
  handle(async (c) => {
    const { match, event } = await loadMatch(c);
    if (!(await canManage(c, c.get("user"), event))) return fail(c, 403, "Only the host or an event admin can enter results directly.");
    checkPlayable(event, match);
    await checkNeutral(c, match);
    const { s1, s2, maps } = readScore(event, match, await readJson(c));
    await applyResult(c, event, match, s1, s2);
    await afterResult(c, event, match.id, maps);
    return c.json({ ok: true });
  }),
);

// A captain of one of the two teams reports the score. If the other captain already reported the
// same score, the result is final. A different score flags the match as disputed for the host.
events.post(
  "/matches/:id/report",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
    checkPlayable(event, match);
    if (event.status !== "in_progress") return fail(c, 409, "This event is finished. Ask the host to fix any scores.");
    if (match.status === "completed") return fail(c, 409, "This match already has a final score. Ask the host if it's wrong.");

    const db = c.env.DB;
    const leads = await leadTeams(db, user.id, match);
    if (!leads.length) return fail(c, 403, "Only the owners, captains and coaches of the two teams in this match can report its score.");
    const myTeam = leads[0];
    const captainRows = { results: leads };

    const { s1, s2, maps } = readScore(event, match, await readJson(c));
    const mapsJson = maps ? JSON.stringify(maps) : null;
    const now = Date.now();

    if (match.report_team_id === null || match.report_team_id === myTeam || captainRows.results.length === 2) {
      // First report, or the same captain changing their own report: wait for the other captain.
      await db
        .prepare(
          `UPDATE matches SET ${CLEAR_REPORT}, report_team_id = ?, report_score1 = ?, report_score2 = ?, report_maps = ?, report_at = ?, updated_at = ?
            WHERE id = ? AND status = 'pending'`,
        )
        .bind(myTeam, s1, s2, mapsJson, now, now, match.id)
        .run();
      return c.json({ ok: true, state: "waiting" });
    }

    // The other captain already reported.
    // With map scores on both sides every map has to match; otherwise the series score does.
    const sameMaps = !mapsJson || !match.report_maps || mapsJson === match.report_maps;
    if (match.report_score1 === s1 && match.report_score2 === s2 && sameMaps) {
      const reportMaps = match.report_maps;
      await applyResult(c, event, match, s1, s2);
      await afterResult(c, event, match.id, maps ?? (reportMaps ? JSON.parse(reportMaps) : null));
      return c.json({ ok: true, state: "confirmed" });
    }
    await db
      .prepare("UPDATE matches SET counter_score1 = ?, counter_score2 = ?, counter_maps = ?, disputed = 1, updated_at = ? WHERE id = ?")
      .bind(s1, s2, mapsJson, now, match.id)
      .run();
    if (!match.disputed) await notifyDispute(c, event, match);
    return c.json({ ok: true, state: "disputed" });
  }),
);

/** "Week 3", "Round 2" or a playoff match's name, for messages. */
export function matchWhere(kind: string, m: Pick<MatchRow, "stage" | "label" | "week" | "round">) {
  if (m.stage === "playoff") return `${m.label ?? "Playoffs"}${kind === "league" && m.week ? ` · Playoff week ${m.week}` : ""}`;
  return kind === "league" ? `Week ${m.week ?? m.round}` : `Round ${m.round}`;
}

/** Tells the host and the event's admins that a match score is disputed. */
async function notifyDispute(c: Context<AppEnv>, event: EventRow, match: MatchRow) {
  const db = c.env.DB;
  const names = await db
    .prepare("SELECT GROUP_CONCAT(name, ' vs ') AS v FROM (SELECT name FROM teams WHERE id IN (?, ?) ORDER BY id = ? DESC)")
    .bind(match.team1_id, match.team2_id, match.team1_id)
    .first<{ v: string | null }>();
  const where = matchWhere(event.kind, match);
  const message = `Disputed score in ${event.name} (${where}): ${names?.v ?? "a match"}. The captains reported different results.`;
  const link = `/event?id=${event.id}`;
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT id, ?, ?, ?, ? FROM (SELECT ? AS id UNION SELECT user_id FROM event_admins WHERE event_id = ?)`,
      )
      .bind(event.id, message, link, now, event.organizer_id, event.id),
    eventAlert(db, "staff_disputes", event.id, message, `/match?id=${match.id}`),
  ]);
}

// ---- Event admins: the host picks players to help run this one event ----
events.post("/events/:id/admins", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!isOwner(user, event)) return fail(c, 403, "Only the host can choose event admins.");
  const username = String((await readJson(c)).username ?? "").trim();
  if (!username) return fail(c, 400, "Enter the username of the player to add.");
  const db = c.env.DB;
  const target = await db.prepare("SELECT id, username FROM users WHERE username = ?").bind(username).first<{ id: number; username: string }>();
  if (!target) return fail(c, 404, `No player named "${username}" was found.`);
  if (target.id === event.organizer_id) return fail(c, 400, "The host already runs this event.");
  const r = await db
    .prepare("INSERT OR IGNORE INTO event_admins (event_id, user_id, added_by, added_at) VALUES (?, ?, ?, ?)")
    .bind(event.id, target.id, user.id, Date.now())
    .run();
  if (!r.meta.changes) return fail(c, 409, `${target.username} is already an admin for this event.`);
  await db
    .prepare("INSERT INTO notifications (user_id, event_id, message, link, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(target.id, event.id, `You're now an admin for ${event.name}. You can set scores and settle disputes there.`, `/event?id=${event.id}`, Date.now())
    .run();
  return c.json({ ok: true }, 201);
});

events.delete("/events/:id/admins/:userId", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  const targetId = idParam(c, "userId");
  if (!event || !targetId) return fail(c, 404, "Event not found.");
  // The host can remove anyone; an event admin can step down themselves.
  if (!isOwner(user, event) && targetId !== user.id) return fail(c, 403, "Only the host can remove event admins.");
  const r = await c.env.DB.prepare("DELETE FROM event_admins WHERE event_id = ? AND user_id = ?").bind(event.id, targetId).run();
  if (!r.meta.changes) return fail(c, 404, "That player isn't an admin for this event.");
  return c.json({ ok: true });
});

// Host or admin clears a result or the captains' reports (e.g. entered by mistake).
events.delete(
  "/matches/:id/result",
  requireUser,
  handle(async (c) => {
    const { match, event } = await loadMatch(c);
    if (!(await canManage(c, c.get("user"), event))) return fail(c, 403, "Only the host or an event admin can clear results.");
    await checkNeutral(c, match);
    const db = c.env.DB;
    const now = Date.now();
    if (match.status !== "completed") {
      if (match.report_team_id === null) return fail(c, 400, "There's no result to clear.");
      await db.prepare(`UPDATE matches SET ${CLEAR_REPORT}, updated_at = ? WHERE id = ?`).bind(now, match.id).run();
      return c.json({ ok: true });
    }
    if (match.is_bye) return fail(c, 400, "There's no result to clear.");
    if (match.stage === "playoff") {
      await changePlayoffResult(c, event, match, null);
      await afterResult(c, event, null, null);
      return c.json({ ok: true });
    }
    const statements = [
      ...(await unlockGroupStage(c, event, match)),
      db
        .prepare(`UPDATE matches SET score1 = NULL, score2 = NULL, winner_id = NULL, status = 'pending', updated_at = ?, ${CLEAR_REPORT} WHERE id = ?`)
        .bind(now, match.id),
    ];
    if (event.kind === "tournament") {
      const next = await db
        .prepare("SELECT * FROM matches WHERE event_id = ? AND round = ? AND slot = ?")
        .bind(event.id, match.round + 1, Math.floor(match.slot / 2))
        .first<MatchRow>();
      if (next) {
        if (next.status === "completed") return fail(c, 409, "The winner has already played their next match. Clear that result first.");
        const column = match.slot % 2 === 0 ? "team1_id" : "team2_id";
        statements.push(db.prepare(`UPDATE matches SET ${column} = NULL, updated_at = ?, ${CLEAR_SETUP} WHERE id = ?`).bind(now, next.id));
      } else {
        statements.push(db.prepare("UPDATE events SET status = 'in_progress', champion_id = NULL WHERE id = ?").bind(event.id));
      }
      await db.batch(statements);
    } else {
      await db.batch(statements);
      await refreshLeagueStatus(c, event.id);
    }
    await afterResult(c, event, null, null);
    return c.json({ ok: true });
  }),
);

/** Matches the user's teams (as captain) still need to report or confirm, for the dashboard. */
export async function matchesToReport(db: D1Database, userId: number) {
  const r = await db
    .prepare(
      `SELECT m.id, m.round, m.week, m.stage, m.label, e.id AS event_id, e.name AS event_name, e.kind,
              mine.id AS my_team_id, mine.name AS my_team, opp.name AS opponent,
              m.report_team_id, m.disputed, m.sched_at, m.sched_prop_team, m.noshow_team_id, m.noshow_disputed, m.noshow_deadline
         FROM matches m
         JOIN events e ON e.id = m.event_id AND e.status = 'in_progress'
         JOIN teams mine ON (mine.owner_id = ?1 OR mine.captain_id = ?1 OR mine.coach_id = ?1) AND mine.id IN (m.team1_id, m.team2_id)
         JOIN teams opp ON opp.id IN (m.team1_id, m.team2_id) AND opp.id != mine.id
        WHERE m.status = 'pending' AND m.is_bye = 0
        ORDER BY e.id, m.round, m.slot
        LIMIT 50`,
    )
    .bind(userId)
    .all<{ id: number; round: number; week: number | null; stage: MatchRow["stage"]; label: string | null; event_id: number; event_name: string; kind: string; my_team_id: number; my_team: string; opponent: string; report_team_id: number | null; disputed: number;
      sched_at: number | null; sched_prop_team: number | null; noshow_team_id: number | null; noshow_disputed: number; noshow_deadline: number | null }>();
  return r.results.map((m) => ({
    ...m,
    where: matchWhere(m.kind, m),
    disputed: !!m.disputed,
    state:
      m.noshow_team_id !== null && m.noshow_team_id !== m.my_team_id && !m.noshow_disputed ? "noshow"
      : m.noshow_team_id !== null ? "noshow_wait"
      : m.disputed ? "disputed"
      : m.report_team_id === null ? (m.sched_prop_team !== null && m.sched_prop_team !== m.my_team_id ? "time" : "report")
      : m.report_team_id === m.my_team_id ? "waiting" : "confirm",
  }));
}


/**
 * After a league result changes: once every league match has a result, the league either ends
 * (no playoffs; the best team overall is champion) or its playoff bracket is drawn.
 */
async function refreshLeagueStatus(c: Context<AppEnv>, eventId: number) {
  const db = c.env.DB;
  const event = await getEvent(c, eventId);
  if (!event) return;
  const [matches, teams] = await Promise.all([
    db.prepare("SELECT * FROM matches WHERE event_id = ?").bind(event.id).all<MatchRow>(),
    db.prepare("SELECT team_id, group_no FROM event_teams WHERE event_id = ?").bind(event.id).all<{ team_id: number; group_no: number | null }>(),
  ]);
  const league = groupStage(matches.results);
  const rules = await leagueRules(db, event);
  if (!league.every((m) => m.status === "completed")) {
    await db.prepare("UPDATE events SET status = 'in_progress', champion_id = NULL WHERE id = ?").bind(event.id).run();
    return;
  }
  if (event.playoff_format === "none") {
    const table = computeStandings(teams.results.map((t) => t.team_id), league, rules);
    await db.prepare("UPDATE events SET status = 'completed', champion_id = ? WHERE id = ?").bind(table[0]?.team_id ?? null, event.id).run();
    return;
  }
  if (event.phase === "playoffs") return;
  // Only the first request to get here draws the bracket.
  // Playoff week 1 starts when the last league week ends, or now if league play ran late.
  const week1 = Math.max(playoffStart(event, lastLeagueWeek(league)) ?? 0, Date.now());
  const claim = await db
    .prepare("UPDATE events SET phase = 'playoffs', status = 'in_progress', champion_id = NULL, playoffs_at = ? WHERE id = ? AND phase IS NOT 'playoffs'")
    .bind(week1, event.id)
    .run();
  if (!claim.meta.changes) return;
  const tables = groupStandings(event, teams.results, league, rules);
  const plan = drawPlayoffs(event, tables);
  await db.batch([
    insertPlayoffPlan(db, event.id, plan, playoffRounds(event)),
    db
      .prepare(
        `UPDATE event_teams SET playoff_seed = (SELECT j.key + 1 FROM json_each(?1) j WHERE j.value = event_teams.team_id)
          WHERE event_id = ?2`,
      )
      .bind(JSON.stringify(playoffSeedOrder(event, tables)), event.id),
  ]);
  await notifyPlayoffsStarted(c, event);
}

/** Turns a bracket plan into playoff matches (league playoffs, and double-elimination tournaments). */
function insertPlayoffPlan(db: D1Database, eventId: number, plan: PlanMatch[], rounds: PlayoffRound[] = []) {
  const pm: PMatch[] = plan.map((p, i) => ({
    id: i,
    pkey: p.pkey,
    team1_id: "team" in p.a ? p.a.team : null,
    team2_id: "team" in p.b ? p.b.team : null,
    team1_src: srcToText(p.a),
    team2_src: srcToText(p.b),
    winner_id: null,
    is_bye: 0,
    status: "pending",
    round: PLAYOFF_ROUND_BASE + i,
  }));
  resolvePlayoffs(pm); // byes go through straight away
  return insertMatches(
    db,
    eventId,
    Date.now(),
    pm.map((m, i) => ({
      round: m.round, slot: 0, team1_id: m.team1_id, team2_id: m.team2_id, winner_id: m.winner_id, is_bye: m.is_bye, status: m.status,
      stage: "playoff", pkey: m.pkey, bracket: plan[i].bracket, bround: plan[i].bround, label: plan[i].label,
      week: rounds.length ? weekOfMatch(rounds, m.pkey) : null,
      team1_src: m.team1_src, team2_src: m.team2_src,
    })),
  );
}

/**
 * The teams that finished in place p (0 = group winners) across all groups, best first. Points
 * leagues compare them by league points (minor bonus points included), then map difference per
 * match, then maps won; wins leagues by win rate, then the same. Head-to-head isn't used here,
 * because teams from different groups mostly never played each other.
 */
function placeAcrossGroups(groups: { standings: Standing[] }[], p: number) {
  const rate = (s: Standing) => (s.played ? s.wins / s.played : 0);
  const diff = (s: Standing) => (s.played ? (s.maps_won - s.maps_lost) / s.played : 0);
  return groups
    .map((g) => g.standings[p])
    .filter(Boolean)
    .sort((x, y) => (y.points ?? 0) - (x.points ?? 0) || rate(y) - rate(x) || diff(y) - diff(x) || y.maps_won - x.maps_won)
    .map((s) => s.team_id);
}

/**
 * Seeds the playoffs from the final group tables. Group winners are seeded first (best among them
 * first, see placeAcrossGroups), then the second-place teams, and so on. The first
 * playoff_wb_per_group places start in the winners bracket; the next playoff_lb_per_group places
 * start in the losers bracket. Where it can, the draw keeps teams from the same group from meeting
 * in their first playoff match.
 */
export function drawPlayoffs(
  event: Pick<EventRow, "playoff_format" | "playoff_wb_per_group" | "playoff_lb_per_group" | "playoff_reset">,
  groups: { standings: Standing[] }[],
): PlanMatch[] {
  const info = new Map<number, SeedInfo>();
  groups.forEach((g, gi) => g.standings.forEach((s, place) => info.set(s.team_id, { group: gi, tier: place })));
  const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => placeAcrossGroups(groups, from + i)).flat();
  const wb = range(0, event.playoff_wb_per_group);
  if (event.playoff_format === "single") return singleElimination(wb, info);
  const lb = range(event.playoff_wb_per_group, event.playoff_lb_per_group);
  return doubleElimination(wb, lb, !!event.playoff_reset, info);
}

/** Playoff teams best seed first (winners bracket places, then losers bracket places), as drawPlayoffs seeds them. */
export function playoffSeedOrder(
  event: Pick<EventRow, "playoff_format" | "playoff_wb_per_group" | "playoff_lb_per_group">,
  groups: { standings: Standing[] }[],
) {
  const n = event.playoff_wb_per_group + (event.playoff_format === "double" ? event.playoff_lb_per_group : 0);
  return Array.from({ length: n }, (_, i) => placeAcrossGroups(groups, i)).flat();
}

/** Lets the owners and captains of the playoff teams know the bracket is out. */
async function notifyPlayoffsStarted(c: Context<AppEnv>, event: EventRow) {
  await c.env.DB.prepare(
    `INSERT INTO notifications (user_id, event_id, message, link, created_at)
     SELECT DISTINCT u.id, ?1, ?2, ?3, ?4
       FROM matches m JOIN teams t ON t.id IN (m.team1_id, m.team2_id)
       JOIN users u ON u.id IN (t.owner_id, t.captain_id)
      WHERE m.event_id = ?1 AND m.stage = 'playoff'`,
  )
    .bind(event.id, `League play in ${event.name} is over and your team made the playoffs. Check the bracket.`, `/event?id=${event.id}`, Date.now())
    .run();
  const teams = await c.env.DB.prepare(
    "SELECT DISTINCT t.id FROM matches m JOIN teams t ON t.id IN (m.team1_id, m.team2_id) WHERE m.event_id = ? AND m.stage = 'playoff'",
  )
    .bind(event.id)
    .all<{ id: number }>();
  await c.env.DB.batch([
    ...teams.results.map((t) => teamAlert(c.env.DB, "signups_playoffs", t.id, event.id, `League play in ${event.name} is over and your team made the playoffs. Check the bracket.`, `/event?id=${event.id}#playoffs`)),
    eventAlert(c.env.DB, "news_start", event.id, `League play in **${event.name}** is over. The playoff bracket is up.`, `/event?id=${event.id}#playoffs`, false),
  ]);
}

// ---- Organizer deletes the event ----
events.delete("/events/:id", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idParam(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!isOwner(user, event)) return fail(c, 403, "Only the host can delete this event.");
  // Once it has started, deleting it would wipe results, records and trophies, so only site admins can.
  if (event.status !== "registration" && !user.is_admin)
    return fail(c, 403, "This event has started, so only a site admin can delete it.");
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM match_subs WHERE match_id IN (SELECT id FROM matches WHERE event_id = ?)").bind(event.id),
    db.prepare("DELETE FROM match_players WHERE match_id IN (SELECT id FROM matches WHERE event_id = ?)").bind(event.id),
    ...clearStats(db, "match_id IN (SELECT id FROM matches WHERE event_id = ?)", event.id),
    db.prepare("DELETE FROM match_stat_shots WHERE match_id IN (SELECT id FROM matches WHERE event_id = ?)").bind(event.id),
    db.prepare("DELETE FROM matches WHERE event_id = ?").bind(event.id),
    db.prepare("DELETE FROM event_admins WHERE event_id = ?").bind(event.id),
    db.prepare("DELETE FROM notifications WHERE event_id = ?").bind(event.id),
    db.prepare("DELETE FROM event_teams WHERE event_id = ?").bind(event.id),
    db.prepare("DELETE FROM event_signup_requests WHERE event_id = ?").bind(event.id),
    db.prepare("DELETE FROM event_players WHERE event_id = ?").bind(event.id),
    db.prepare("DELETE FROM images WHERE kind = 'event' AND ref_id = ?").bind(event.id),
    db.prepare("DELETE FROM event_announcements WHERE event_id = ?").bind(event.id),
    // Its minor tournaments stay, as stand-alone tournaments.
    db.prepare("UPDATE events SET parent_event_id = NULL, league_teams_only = 0 WHERE parent_event_id = ?").bind(event.id),
    db.prepare("DELETE FROM events WHERE id = ?").bind(event.id),
  ]);
  return c.json({ ok: true });
});

/** Minor tournaments inside the given leagues, with their winners. */
export async function minorsOf(db: D1Database, leagueIds: number[]) {
  if (!leagueIds.length) return [];
  return (
    await db
      .prepare(
        `SELECT e.id, e.name, e.status, e.parent_event_id, e.team_size, e.best_of, e.game_mode, e.starts_at, e.max_teams, e.league_teams_only, e.minor_seeding,
                (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = e.id) AS team_count,
                e.champion_id, COALESCE(cu.username, ct.name) AS champion_name, ct.tag AS champion_tag, ct.solo_user_id AS champion_solo_id
           FROM events e LEFT JOIN teams ct ON ct.id = e.champion_id LEFT JOIN users cu ON cu.id = ct.solo_user_id
          WHERE e.parent_event_id IN (SELECT value FROM json_each(?))
          ORDER BY COALESCE(e.starts_at, e.created_at)`,
      )
      .bind(JSON.stringify(leagueIds))
      .all()
  ).results;
}

/** Events a team is currently playing in; used to stop a team disbanding mid-event. */
export async function activeEventsForTeam(db: D1Database, teamId: number) {
  const r = await db
    .prepare(
      `SELECT e.name FROM event_teams et JOIN events e ON e.id = et.event_id
        WHERE et.team_id = ? AND e.status = 'in_progress'`,
    )
    .bind(teamId)
    .all<{ name: string }>();
  return r.results.map((e) => e.name);
}

/** The user's teams among the two in a match that they lead (owner, captain or coach; 1v1: the player). */
export async function leadTeams(db: D1Database, userId: number, match: Pick<MatchRow, "team1_id" | "team2_id">) {
  const r = await db
    .prepare("SELECT id FROM teams WHERE (owner_id = ?1 OR captain_id = ?1 OR coach_id = ?1) AND id IN (?2, ?3) ORDER BY id = ?2 DESC")
    .bind(userId, match.team1_id ?? 0, match.team2_id ?? 0)
    .all<{ id: number }>();
  return r.results.map((t) => t.id);
}

/**
 * After a result is set or cleared: saves the map scores and who played (finished match), and
 * tidies matches that are back to pending (no map scores, no players saved, subs only for the teams
 * now in them). The lineup is the tournament picks, or a league team's starters with any subs swapped in.
 */
export async function afterResult(c: Context<AppEnv>, event: EventRow, matchId: number | null, maps: [number, number][] | null) {
  const db = c.env.DB;
  // Player stats belong to the maps that were played: a match back to pending loses them, and so
  // does a final result whose map scores changed.
  const old = matchId !== null ? await db.prepare("SELECT map_scores FROM matches WHERE id = ?").bind(matchId).first<{ map_scores: string | null }>() : null;
  const statements = [
    ...clearStats(db, "match_id IN (SELECT id FROM matches WHERE event_id = ? AND status = 'pending')", event.id),
    db.prepare("DELETE FROM match_stat_shots WHERE match_id IN (SELECT id FROM matches WHERE event_id = ? AND status = 'pending')").bind(event.id),
    ...(matchId !== null && (old?.map_scores ?? null) !== (maps ? JSON.stringify(maps) : null) ? clearStats(db, "match_id = ?", matchId) : []),
    db.prepare("UPDATE matches SET map_scores = NULL WHERE event_id = ? AND status = 'pending' AND map_scores IS NOT NULL").bind(event.id),
    db.prepare("DELETE FROM match_players WHERE match_id IN (SELECT id FROM matches WHERE event_id = ? AND status = 'pending')").bind(event.id),
    db
      .prepare(
        `DELETE FROM match_subs WHERE EXISTS (SELECT 1 FROM matches m WHERE m.id = match_subs.match_id AND m.event_id = ?
            AND match_subs.team_id NOT IN (COALESCE(m.team1_id, 0), COALESCE(m.team2_id, 0)))`,
      )
      .bind(event.id),
  ];
  if (matchId !== null) {
    statements.push(
      db.prepare("UPDATE matches SET map_scores = ? WHERE id = ? AND status = 'completed'").bind(maps ? JSON.stringify(maps) : null, matchId),
      db.prepare("DELETE FROM match_players WHERE match_id = ?").bind(matchId),
      db
        .prepare(
          `INSERT OR IGNORE INTO match_players (match_id, team_id, user_id)
           SELECT m.id, p.team_id, p.user_id FROM matches m JOIN event_players p ON p.event_id = m.event_id AND p.team_id IN (m.team1_id, m.team2_id)
            WHERE m.id = ?1 AND m.status = 'completed'
           UNION
           SELECT m.id, tm.team_id, tm.user_id FROM matches m JOIN team_members tm ON tm.team_id IN (m.team1_id, m.team2_id)
            WHERE m.id = ?1 AND m.status = 'completed' AND tm.roster_role = 'starter'
              AND NOT EXISTS (SELECT 1 FROM event_players p WHERE p.event_id = m.event_id AND p.team_id = tm.team_id)
              AND NOT EXISTS (SELECT 1 FROM match_subs s WHERE s.match_id = m.id AND s.out_user_id = tm.user_id)
           UNION
           SELECT m.id, s.team_id, s.in_user_id FROM matches m JOIN match_subs s ON s.match_id = m.id
            WHERE m.id = ?1 AND m.status = 'completed'`,
        )
        .bind(matchId),
    );
  }
  await db.batch(statements);
  if (matchId !== null) await resultAlerts(db, event, matchId);
  const fresh = await db.prepare("SELECT * FROM events WHERE id = ?").bind(event.id).first<EventRow>();
  if (fresh) await markReady(db, fresh);
  // Players in the match may have unlocked achievements (wins, streaks, titles), now that who played is saved.
  if (matchId !== null) checkLater(c, matchPlayerIds(db, matchId).then((ids) => checkMany(db, ids)));
}

/** A final score in both teams' Discord channels and the event's (their "Results" alerts). */
async function resultAlerts(db: D1Database, event: EventRow, matchId: number) {
  const m = await db
    .prepare(
      `SELECT m.*, COALESCE(u1.username, t1.name) AS n1, COALESCE(u2.username, t2.name) AS n2
         FROM matches m LEFT JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN users u1 ON u1.id = t1.solo_user_id
         LEFT JOIN teams t2 ON t2.id = m.team2_id LEFT JOIN users u2 ON u2.id = t2.solo_user_id
        WHERE m.id = ? AND m.status = 'completed' AND m.is_bye = 0`,
    )
    .bind(matchId)
    .first<MatchRow & { n1: string | null; n2: string | null }>();
  if (!m || !m.team1_id || !m.team2_id || m.score1 === null || m.score2 === null) return;
  const first = m.winner_id === m.team2_id;
  const [wn, ln, ws, ls] = first ? [m.n2, m.n1, m.score2, m.score1] : [m.n1, m.n2, m.score1, m.score2];
  const message = `**${event.name}** (${matchWhere(event.kind, m)}): **${wn ?? "A team"}** beat ${ln ?? "a team"} ${ws}-${ls}${m.forfeit_team_id ? " by forfeit" : ""}.`;
  const link = `/match?id=${m.id}`;
  await db.batch([
    teamAlert(db, m.winner_id === m.team1_id ? "results_wins" : "results_losses", m.team1_id, event.id, message, link, false),
    teamAlert(db, m.winner_id === m.team2_id ? "results_wins" : "results_losses", m.team2_id, event.id, message, link, false),
    eventAlert(db, event.kind === "league" && m.stage !== "playoff" ? "results_regular" : "results_bracket", event.id, message, link, false),
  ]);
}

/**
 * Stamps ready_at on matches whose two teams are now known. In tournaments everyone playing for
 * those teams (the picked players, plus the owner, captain and coach) gets a "your match is ready"
 * notification; the 10-minute no-show wait counts from this moment.
 */
export async function markReady(db: D1Database, event: EventRow) {
  if (event.status !== "in_progress") return;
  const now = Date.now();
  // A match waits until its day starts. With one day, that's the tournament's start time, for a host who starts early.
  const waiting: number[] = [];
  let dayOf: ((m: Pick<MatchRow, "stage" | "pkey" | "round">) => number | null) | null = null;
  const cfg = event.kind === "tournament" ? parseDays(event.tournament_days) : null;
  if (cfg) {
    const rounds = tournamentRounds(event, await countEntries(db, event.id), cfg);
    const starts = dayStarts(event, Math.max(1, ...rounds.map((x) => x.day)), cfg);
    dayOf = (m) => dayOfMatch(rounds, m);
    const due = await db
      .prepare(
        `SELECT id, stage, pkey, round FROM matches WHERE event_id = ? AND status = 'pending' AND is_bye = 0
            AND team1_id IS NOT NULL AND team2_id IS NOT NULL AND ready_at IS NULL`,
      )
      .bind(event.id)
      .all<Pick<MatchRow, "id" | "stage" | "pkey" | "round">>();
    for (const m of due.results) {
      const start = starts[(dayOf(m) ?? 1) - 1] ?? null;
      if (start !== null && start > now) waiting.push(m.id);
    }
  } else if (event.kind === "tournament" && event.starts_at && event.starts_at > now) return;
  const r = await db
    .prepare(
      `UPDATE matches SET ready_at = ?1 WHERE event_id = ?2 AND status = 'pending' AND is_bye = 0
          AND team1_id IS NOT NULL AND team2_id IS NOT NULL AND ready_at IS NULL
          AND id NOT IN (SELECT value FROM json_each(?3))
       RETURNING id, team1_id, team2_id, round, stage, label, week, pkey`,
    )
    .bind(now, event.id, JSON.stringify(waiting))
    .all<Pick<MatchRow, "id" | "team1_id" | "team2_id" | "round" | "stage" | "label" | "week" | "pkey">>();
  if (event.kind !== "tournament" || !r.results.length) return;
  const names = await db
    .prepare(
      `SELECT t.id, COALESCE(su.username, t.name) AS name FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id
        WHERE t.id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(r.results.flatMap((m) => [m.team1_id, m.team2_id])))
    .all<{ id: number; name: string }>();
  const nameOf = (id: number | null) => names.results.find((t) => t.id === id)?.name ?? "your opponent";
  const readyText = (m: (typeof r.results)[number], teamId: number) =>
    `Your next match in ${event.name} is ready: ${nameOf(teamId)} vs ${nameOf(teamId === m.team1_id ? m.team2_id : m.team1_id)} (${matchWhere(event.kind, m)}${dayOf && dayOf(m) ? `, Day ${dayOf(m)}` : ""}). Join now. After 10 minutes the other side can report a no-show.`;
  await db.batch(
    r.results.flatMap((m) =>
      [m.team1_id!, m.team2_id!].flatMap((teamId) => [
        teamAlert(db, "matches_ready", teamId, event.id, readyText(m, teamId), `/match?id=${m.id}`),
        db
          .prepare(
            `INSERT INTO notifications (user_id, event_id, message, link, created_at)
             SELECT DISTINCT uid, ?1, ?2, ?3, ?4 FROM (
               SELECT user_id AS uid FROM event_players WHERE event_id = ?1 AND team_id = ?5
               UNION SELECT owner_id FROM teams WHERE id = ?5 UNION SELECT captain_id FROM teams WHERE id = ?5
               UNION SELECT coach_id FROM teams WHERE id = ?5) WHERE uid IS NOT NULL`,
          )
          .bind(event.id, readyText(m, teamId), `/match?id=${m.id}`, now, teamId),
      ]),
    ),
  );
}

/**
 * Every minute (cron): tournaments where a match is waiting for its day, or for the tournament's
 * start time, to come. Once it does its matches become ready and the players get the ready notification.
 */
export async function tournamentDaysTick(env: AppEnv["Bindings"]) {
  const db = env.DB;
  const rows = await db
    .prepare(
      `SELECT * FROM events e WHERE e.kind = 'tournament' AND e.status = 'in_progress' AND (e.tournament_days IS NOT NULL OR e.starts_at <= ?)
          AND EXISTS (SELECT 1 FROM matches m WHERE m.event_id = e.id AND m.status = 'pending' AND m.is_bye = 0
                        AND m.team1_id IS NOT NULL AND m.team2_id IS NOT NULL AND m.ready_at IS NULL)`,
    )
    .bind(Date.now())
    .all<EventRow>();
  for (const e of rows.results) await markReady(db, e).catch((err) => console.error("tournament days", e.id, err?.stack ?? err));
}
