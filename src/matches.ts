import { Hono } from "hono";
import type { Context } from "hono";
import { REQUIRE_ACTIVISION_ID, bannedMessage, isBanned, requireUser } from "./auth";
import {
  bestOfFor,
  canManage,
  checkNeutral,
  daysTeamCount,
  handle,
  isEventAdmin,
  leadTeams,
  loadMatch,
  matchWhere,
  ResultError,
} from "./events";
import type { EventRow, MatchRow } from "./events";
import type { AppEnv, User } from "./types";
import { fail, readJson } from "./util";
import { expireNoShows, noShowBlock, NOSHOW_RULES, pickWindow, playWindow } from "./schedule";
import { applyVeto, autoSteps, buildVeto, MODE_NAMES, SIDES, vetoState } from "./veto";
import type { AB, Veto } from "./veto";
import { dayOfMatch, dayStarts, parseDays, tournamentRounds } from "./tournamentdays";

// The match page (/match?id=N): both teams and lineups, Team A / Team B, the CDL map veto,
// map-by-map scores (reported and confirmed through /matches/:id/report in events.ts), league subs
// and the match chat. The owner, captain or coach of each team runs their side of it.

export const matches = new Hono<AppEnv>();

const parse = <T>(json: string | null): T | null => (json ? (JSON.parse(json) as T) : null);

/** Seeds that decide who picks Team A or B: tournament seeds, or league playoff seeds. League play has none. */
async function seedsFor(c: Context<AppEnv>, event: EventRow, match: MatchRow) {
  if (event.kind === "league" && match.stage !== "playoff") return null;
  const col = event.kind === "league" ? "playoff_seed" : "seed";
  const r = await c.env.DB.prepare(`SELECT team_id, ${col} AS seed FROM event_teams WHERE event_id = ? AND team_id IN (?, ?)`)
    .bind(event.id, match.team1_id ?? 0, match.team2_id ?? 0)
    .all<{ team_id: number; seed: number | null }>();
  const s1 = r.results.find((x) => x.team_id === match.team1_id)?.seed ?? null;
  const s2 = r.results.find((x) => x.team_id === match.team2_id)?.seed ?? null;
  if (s1 === null || s2 === null || s1 === s2) return null;
  return { higher: s1 < s2 ? match.team1_id! : match.team2_id!, seeds: { [match.team1_id!]: s1, [match.team2_id!]: s2 } };
}

/** The match can still be set up (A/B, veto, subs): both teams known, event running, no score in yet. */
function checkOpen(event: EventRow, match: MatchRow) {
  if (event.status === "registration") throw new ResultError(409, "The event hasn't started yet.");
  if (event.status === "completed") throw new ResultError(409, "This event is finished.");
  if (match.is_bye || match.team1_id === null || match.team2_id === null) throw new ResultError(400, "Both teams aren't known yet for this match.");
  if (match.status === "completed") throw new ResultError(409, "This match is already finished.");
  if (match.report_team_id !== null) throw new ResultError(409, "A score has been reported, so the match setup is locked. The host can clear the report if needed.");
}

function checkNotBanned(user: User) {
  if (isBanned(user.banned_until)) throw new ResultError(403, bannedMessage(user));
}

function teamOf(match: MatchRow, ab: AB) {
  const a = match.team_a_id!;
  return ab === "A" ? a : a === match.team1_id ? match.team2_id! : match.team1_id!;
}

// ---- The match page ----
matches.get(
  "/matches/:id",
  handle(async (c) => {
    const user = c.get("user");
    // An unanswered no-show report past its deadline becomes a forfeit before the page is shown.
    const idNum = Number(c.req.param("id"));
    if (Number.isInteger(idNum) && idNum > 0) await expireNoShows(c.env, { matchId: idNum });
    const { match, event } = await loadMatch(c);
    const db = c.env.DB;
    const ids = [match.team1_id, match.team2_id].filter((x): x is number => x !== null);
    const idList = JSON.stringify(ids);
    const [teamRows, organizer, picks, subs, played] = await Promise.all([
      db
        .prepare(
          `SELECT t.id, COALESCE(su.username, t.name) AS name, t.tag, t.logo_at, t.solo_user_id, su.avatar_at AS solo_avatar_at
             FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id WHERE t.id IN (SELECT value FROM json_each(?))`,
        )
        .bind(idList)
        .all<{ id: number; name: string; tag: string; logo_at: number | null; solo_user_id: number | null; solo_avatar_at: number | null }>(),
      db.prepare("SELECT username FROM users WHERE id = ?").bind(event.organizer_id).first<{ username: string }>(),
      db
        .prepare(
          `SELECT p.team_id, u.id, u.username, u.ign FROM event_players p JOIN users u ON u.id = p.user_id
            WHERE p.event_id = ? AND p.team_id IN (SELECT value FROM json_each(?)) ORDER BY u.username`,
        )
        .bind(event.id, idList)
        .all<{ team_id: number; id: number; username: string; ign: string | null }>(),
      db
        .prepare("SELECT team_id, out_user_id, in_user_id FROM match_subs WHERE match_id = ? ORDER BY added_at")
        .bind(match.id)
        .all<{ team_id: number; out_user_id: number; in_user_id: number }>(),
      db
        .prepare(
          `SELECT p.team_id, u.id, u.username, u.ign FROM match_players p JOIN users u ON u.id = p.user_id
            WHERE p.match_id = ? ORDER BY u.username`,
        )
        .bind(match.id)
        .all<{ team_id: number; id: number; username: string; ign: string | null }>(),
    ]);

    // Lineups: who played (finished matches), else the tournament picks, else the active roster.
    type P = { id: number; username: string; ign: string | null; role: string };
    const lineups: Record<number, P[]> = {};
    if (played.results.length) for (const p of played.results) (lineups[p.team_id] ??= []).push({ ...p, role: "played" });
    else if (picks.results.length) for (const p of picks.results) (lineups[p.team_id] ??= []).push({ ...p, role: "starter" });
    else if (ids.length) {
      const roster = await db
        .prepare(
          `SELECT m.team_id, u.id, u.username, u.ign, m.roster_role AS role, u.banned_until FROM team_members m JOIN users u ON u.id = m.user_id
            WHERE m.team_id IN (SELECT value FROM json_each(?)) AND m.roster_role IS NOT NULL
            ORDER BY CASE m.roster_role WHEN 'starter' THEN 0 ELSE 1 END, u.username`,
        )
        .bind(idList)
        .all<P & { team_id: number; banned_until: number | null }>();
      for (const p of roster.results)
        (lineups[p.team_id] ??= []).push({ id: p.id, username: p.username, ign: p.ign, role: p.role, ...(isBanned(p.banned_until) ? { banned: true } : {}) });
    }

    const seeds = match.team1_id && match.team2_id ? await seedsFor(c, event, match) : null;
    const leads = user && ids.length ? await leadTeams(db, user.id, match) : [];
    const member = user && ids.length
      ? (
          await db
            .prepare(
              `SELECT team_id FROM team_members WHERE user_id = ?1 AND team_id IN (SELECT value FROM json_each(?2))
               UNION SELECT id FROM teams WHERE solo_user_id = ?1 AND id IN (SELECT value FROM json_each(?2))`,
            )
            .bind(user.id, idList)
            .all<{ team_id: number }>()
        ).results.map((r) => r.team_id)
      : [];
    const manage = await canManage(c, user, event);
    const official = !!user && (event.organizer_id === user.id || (await isEventAdmin(c, user, event)));
    const veto = parse<Veto>(match.veto);
    const bestOf = bestOfFor(event, match);

    return c.json({
      match: {
        id: match.id,
        status: match.status,
        is_bye: !!match.is_bye,
        stage: match.stage,
        label: match.label,
        week: match.week,
        round: match.round,
        group_no: match.group_no,
        bracket: match.bracket,
        where: matchWhere(event.kind, match),
        team1_id: match.team1_id,
        team2_id: match.team2_id,
        score1: match.score1,
        score2: match.score2,
        winner_id: match.winner_id,
        disputed: !!match.disputed,
        report_team_id: match.report_team_id,
        report_score1: match.report_score1,
        report_score2: match.report_score2,
        counter_score1: match.counter_score1,
        counter_score2: match.counter_score2,
        report_maps: parse(match.report_maps),
        counter_maps: parse(match.counter_maps),
        map_scores: parse(match.map_scores),
        team_a_id: match.team_a_id,
        ab_how: match.ab_how,
        best_of: bestOf,
        to_win: Math.ceil(bestOf / 2),
        stats_status: (match as MatchRow & { stats_status?: string | null }).stats_status ?? null,
        ready_at: match.ready_at,
        sched_at: match.sched_at,
        sched_prop_at: match.sched_prop_at,
        sched_prop_team: match.sched_prop_team,
        noshow_team_id: match.noshow_team_id,
        noshow_at: match.noshow_at,
        noshow_deadline: match.noshow_deadline,
        noshow_disputed: !!match.noshow_disputed,
        forfeit_team_id: match.forfeit_team_id,
      },
      // Match time (leagues) and no-show rules, all times in ms; the page shows them in the viewer's time zone.
      timing: {
        now: Date.now(),
        week: playWindow(event, match),
        pick: pickWindow(event, match),
        noshow_wait: NOSHOW_RULES[event.kind].wait,
        noshow_reply: NOSHOW_RULES[event.kind].reply,
        noshow_block: match.status === "pending" && match.team1_id && match.team2_id ? noShowBlock(event, match) : null,
        // Tournaments over several days: the day this match is on, and when that day starts.
        day: await matchDay(db, event, match),
      },
      event: {
        id: event.id,
        name: event.name,
        kind: event.kind,
        status: event.status,
        game_mode: event.game_mode,
        team_size: event.team_size,
        organizer: organizer?.username ?? "unknown",
      },
      teams: teamRows.results,
      seeds: seeds?.seeds ?? null,
      ab_chooser: seeds?.higher ?? null,
      lineups,
      subs: subs.results,
      veto: veto ? { ...veto, state: vetoState(veto) } : null,
      sides: SIDES,
      mode_names: MODE_NAMES,
      viewer: {
        logged_in: !!user,
        lead_team_ids: leads,
        member_team_ids: member,
        can_manage: manage,
        in_match: member.length > 0 || leads.length > 0,
        can_chat: member.length > 0 || official,
        banned: !!user && isBanned(user.banned_until),
      },
    });
  }),
);

matches.use("/matches/:id/*", requireUser);

// ---- Team A / Team B ----
// The higher seed picks (body.side = 'A' or 'B'). Without seeds (league play), either team's owner,
// captain or coach presses the random button (body.random = true). The host or an event admin can
// do either. Assigning A/B starts the map veto from the current CDL rules.
matches.post(
  "/matches/:id/ab",
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    checkOpen(event, match);
    checkNotBanned(user);
    if (match.team_a_id !== null) return fail(c, 409, "Team A and Team B are already set.");
    const db = c.env.DB;
    const body = await readJson(c);
    const leads = await leadTeams(db, user.id, match);
    const manage = await canManage(c, user, event);
    if (!leads.length && !manage) return fail(c, 403, "Only the owners, captains and coaches of these two teams (or the host) can do this.");
    const seeds = await seedsFor(c, event, match);
    let teamA: number;
    let how: string;
    if (body.random) {
      if (seeds && !manage) return fail(c, 400, "The higher seed chooses Team A or Team B in this match.");
      const r = new Uint32Array(1);
      crypto.getRandomValues(r);
      teamA = r[0] % 2 === 0 ? match.team1_id! : match.team2_id!;
      how = "random";
    } else {
      const side = String(body.side ?? "");
      if (side !== "A" && side !== "B") return fail(c, 400, "Choose Team A or Team B.");
      if (!seeds) return fail(c, 400, "Neither team is seeded higher here, so use the random button.");
      if (!leads.includes(seeds.higher) && !manage) return fail(c, 403, "The higher seed chooses Team A or Team B.");
      const lower = seeds.higher === match.team1_id ? match.team2_id! : match.team1_id!;
      teamA = side === "A" ? seeds.higher : lower;
      how = "seed";
    }
    const rules = await db.prepare("SELECT content FROM site_rules WHERE id = 1").first<{ content: string }>();
    const veto = buildVeto(rules?.content ?? "", bestOfFor(event, match), event.game_mode);
    if (veto) autoSteps(veto, Date.now());
    const r = await db
      .prepare("UPDATE matches SET team_a_id = ?, ab_how = ?, veto = ?, updated_at = ? WHERE id = ? AND team_a_id IS NULL AND status = 'pending'")
      .bind(teamA, how, veto ? JSON.stringify(veto) : null, Date.now(), match.id)
      .run();
    if (!r.meta.changes) return fail(c, 409, "Team A and Team B were just set. Refresh the page.");
    return c.json({ ok: true, team_a_id: teamA });
  }),
);

// ---- Map veto: the team whose turn it is bans, picks a map or picks a side ----
matches.post(
  "/matches/:id/veto",
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    checkOpen(event, match);
    checkNotBanned(user);
    const veto = parse<Veto>(match.veto);
    if (!veto || match.team_a_id === null) return fail(c, 409, "Set Team A and Team B first.");
    const next = vetoState(veto).next;
    if (!next) return fail(c, 409, "The map veto is already finished.");
    const acting = teamOf(match, next.team);
    const leads = await leadTeams(c.env.DB, user.id, match);
    if (!leads.includes(acting)) return fail(c, 403, `It's Team ${next.team}'s turn. Only their owner, captain or coach can choose.`);
    const body = await readJson(c);
    const err = applyVeto(veto, body.value === undefined ? null : String(body.value), user.id, Date.now());
    if (err) return fail(c, 400, err);
    const r = await c.env.DB.prepare("UPDATE matches SET veto = ?, updated_at = ? WHERE id = ? AND veto = ?")
      .bind(JSON.stringify(veto), Date.now(), match.id, match.veto)
      .run();
    if (!r.meta.changes) return fail(c, 409, "The veto just changed. Refresh the page.");
    return c.json({ ok: true });
  }),
);

// Host or an event admin starts the veto over (Team A/B too), e.g. after a mistake.
matches.delete(
  "/matches/:id/veto",
  handle(async (c) => {
    const { match, event } = await loadMatch(c);
    if (!(await canManage(c, c.get("user"), event))) return fail(c, 403, "Only the host or an event admin can restart the veto.");
    await checkNeutral(c, match);
    checkOpen(event, match);
    await c.env.DB.prepare("UPDATE matches SET team_a_id = NULL, ab_how = NULL, veto = NULL, updated_at = ? WHERE id = ?")
      .bind(Date.now(), match.id)
      .run();
    return c.json({ ok: true });
  }),
);

// ---- League subs: a sub plays the whole series in place of a starter ----
matches.post(
  "/matches/:id/subs",
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    if (event.kind !== "league") return fail(c, 400, "Subs aren't allowed in tournaments.");
    checkOpen(event, match);
    checkNotBanned(user);
    const db = c.env.DB;
    const body = await readJson(c);
    const teamId = Number(body.team_id);
    const outId = Number(body.out_user_id);
    const inId = Number(body.in_user_id);
    if (teamId !== match.team1_id && teamId !== match.team2_id) return fail(c, 400, "That team isn't in this match.");
    if (!(await leadTeams(db, user.id, match)).includes(teamId)) return fail(c, 403, "Only your team's owner, captain or coach can bring in a sub.");
    const rows = await db
      .prepare("SELECT m.user_id, m.roster_role, u.ign, u.activision_id, u.banned_until, u.username FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = ? AND m.user_id IN (?, ?)")
      .bind(teamId, outId, inId)
      .all<{ user_id: number; roster_role: string | null; ign: string | null; activision_id: string | null; banned_until: number | null; username: string }>();
    const out = rows.results.find((r) => r.user_id === outId);
    const sub = rows.results.find((r) => r.user_id === inId);
    if (!out || out.roster_role !== "starter") return fail(c, 400, "Choose one of your starters to sit out.");
    if (!sub || sub.roster_role !== "sub") return fail(c, 400, "Choose one of your team's subs to play.");
    if (!sub.ign) return fail(c, 400, `${sub.username} needs an in-game name before they can play.`);
    if (REQUIRE_ACTIVISION_ID && !sub.activision_id) return fail(c, 400, `${sub.username} needs an Activision ID on their profile before they can play.`);
    if (isBanned(sub.banned_until)) return fail(c, 403, `${sub.username} is banned and can't play.`);
    const r = await db
      .prepare(
        `INSERT INTO match_subs (match_id, team_id, out_user_id, in_user_id, added_by, added_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM match_subs WHERE match_id = ?1 AND (out_user_id IN (?3, ?4) OR in_user_id IN (?3, ?4)))`,
      )
      .bind(match.id, teamId, outId, inId, user.id, Date.now())
      .run();
    if (!r.meta.changes) return fail(c, 409, "One of those players is already part of a sub for this match.");
    return c.json({ ok: true }, 201);
  }),
);

matches.delete(
  "/matches/:id/subs/:outId",
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    checkOpen(event, match);
    const db = c.env.DB;
    const outId = Number(c.req.param("outId"));
    const row = await db.prepare("SELECT team_id FROM match_subs WHERE match_id = ? AND out_user_id = ?").bind(match.id, outId).first<{ team_id: number }>();
    if (!row) return fail(c, 404, "That sub wasn't found.");
    const leads = await leadTeams(db, user.id, match);
    if (!leads.includes(row.team_id) && !(await canManage(c, user, event))) return fail(c, 403, "Only that team's owner, captain or coach can undo the sub.");
    await db.prepare("DELETE FROM match_subs WHERE match_id = ? AND out_user_id = ?").bind(match.id, outId).run();
    return c.json({ ok: true });
  }),
);

/** The day a tournament match is played on (tournaments over several days), or null. */
async function matchDay(db: D1Database, event: EventRow, match: MatchRow) {
  const cfg = event.kind === "tournament" ? parseDays(event.tournament_days) : null;
  if (!cfg) {
    // One day, started before its start time: matches wait for it (day null = no day number to show).
    return event.kind === "tournament" && event.starts_at !== null && event.starts_at > Date.now() ? { day: null, start: event.starts_at } : null;
  }
  const n = (await db.prepare("SELECT COUNT(*) AS n FROM event_teams WHERE event_id = ?").bind(event.id).first<{ n: number }>())?.n ?? 0;
  const rounds = tournamentRounds(event, daysTeamCount(event, n), cfg);
  const day = dayOfMatch(rounds, match);
  if (!day) return null;
  return { day, start: dayStarts(event, day, cfg)[day - 1] };
}
