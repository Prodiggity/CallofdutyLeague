import { Hono } from "hono";
import { groupStandings, handle, leagueRules, loadMatch, matchWhere } from "./events";
import type { EventRow, MatchRow } from "./events";
import { totals } from "./stats";
import type { AppEnv } from "./types";
import { MODE_NAMES, MODES, vetoState } from "./veto";
import type { Mode, Veto } from "./veto";

// Match preview and head-to-head (/match?id=N#preview, and the Storylines box on the Watch page).
//
// For a match that hasn't been played yet: each side's record (all time and in this event), recent
// form, map record by mode, past meetings between the two, the players expected to play with their
// confirmed stats (PR #87, player_map_stats), and a few ready-made storylines for casters.
// Everything is worked out from finished matches when the page asks; nothing is stored.

export const preview = new Hono<AppEnv>();

const FORM = 5; // matches shown as "recent form"
const MEETINGS = 10; // past meetings listed
const MIN_MAPS_FOR_STAR = 3; // maps a player needs before they can be "the player to watch"

interface Played {
  id: number;
  event_id: number;
  event_name: string;
  kind: string;
  round: number;
  week: number | null;
  stage: MatchRow["stage"];
  label: string | null;
  team1_id: number;
  team2_id: number;
  score1: number | null;
  score2: number | null;
  winner_id: number | null;
  forfeit_team_id: number | null;
  veto: string | null;
  map_scores: string | null;
  game_mode: string | null;
  updated_at: number;
}

interface Side {
  id: number;
  name: string;
  tag: string;
  logo_at: number | null;
  solo_user_id: number | null;
  solo_avatar_at: number | null;
}

const ordinal = (n: number) => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th";
  return `${n}${s}`;
};
const kdText = (k: number, d: number) => (d ? k / d : k).toFixed(2);

/** The modes of each map that was played, when they're known (from the veto, or a single-mode event). */
function mapModes(m: Played): (Mode | null)[] {
  const scores = m.map_scores ? (JSON.parse(m.map_scores) as [number, number][]) : [];
  const veto = m.veto ? (JSON.parse(m.veto) as Veto) : null;
  const single = MODES.includes(m.game_mode as Mode) ? (m.game_mode as Mode) : null;
  return scores.map((_, i) => veto?.games[i]?.mode ?? single);
}

/** Records for one team from its finished matches (newest first). */
function teamRecord(teamId: number, played: Played[]) {
  const rec = { played: 0, wins: 0, losses: 0, maps_won: 0, maps_lost: 0 };
  const modes: Record<Mode, { won: number; lost: number }> = { hardpoint: { won: 0, lost: 0 }, snd: { won: 0, lost: 0 }, hijack: { won: 0, lost: 0 } };
  const maps = new Map<string, { mode: Mode | null; won: number; lost: number }>();
  for (const m of played) {
    const first = m.team1_id === teamId;
    rec.played++;
    if (m.winner_id === teamId) rec.wins++;
    else rec.losses++;
    rec.maps_won += (first ? m.score1 : m.score2) ?? 0;
    rec.maps_lost += (first ? m.score2 : m.score1) ?? 0;
    if (!m.map_scores) continue;
    const scores = JSON.parse(m.map_scores) as [number, number][];
    const ms = mapModes(m);
    const names = m.veto ? vetoState(JSON.parse(m.veto) as Veto).maps : {};
    scores.forEach(([a, b], i) => {
      const won = first ? a > b : b > a;
      const mode = ms[i];
      if (mode) modes[mode][won ? "won" : "lost"]++;
      const name = names[i + 1];
      if (name) {
        const key = `${mode ?? ""}|${name}`;
        const r = maps.get(key) ?? { mode, won: 0, lost: 0 };
        r[won ? "won" : "lost"]++;
        maps.set(key, r);
      }
    });
  }
  // Current streak of wins or losses.
  let streak: { type: "W" | "L"; n: number } | null = null;
  for (const m of played) {
    const t = m.winner_id === teamId ? "W" : "L";
    if (!streak) streak = { type: t, n: 1 };
    else if (streak.type === t) streak.n++;
    else break;
  }
  const best = [...maps.entries()]
    .map(([key, r]) => ({ map: key.split("|")[1], mode: r.mode, won: r.won, lost: r.lost }))
    .filter((r) => r.won + r.lost >= 2)
    .sort((x, y) => y.won / (y.won + y.lost) - x.won / (x.won + x.lost) || y.won - x.won)
    .slice(0, 3);
  return { record: rec, modes, best_maps: best, streak };
}

preview.get(
  "/matches/:id/preview",
  handle(async (c) => {
    const { match, event } = await loadMatch(c);
    const db = c.env.DB;
    if (match.is_bye || match.team1_id === null || match.team2_id === null)
      return c.json({ ready: false, reason: "Both teams aren't known yet." });
    const ids = [match.team1_id, match.team2_id] as const;
    const idList = JSON.stringify(ids);

    const [sideRows, playedRows, eventTeams, picks, roster] = await Promise.all([
      db
        .prepare(
          `SELECT t.id, COALESCE(su.username, t.name) AS name, t.tag, t.logo_at, t.solo_user_id, su.avatar_at AS solo_avatar_at
             FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id WHERE t.id IN (SELECT value FROM json_each(?))`,
        )
        .bind(idList)
        .all<Side>(),
      // Every finished match either team played (not this one, not byes). Newest first.
      db
        .prepare(
          `SELECT m.id, m.event_id, e.name AS event_name, e.kind, m.round, m.week, m.stage, m.label, m.team1_id, m.team2_id, m.score1, m.score2,
                  m.winner_id, m.forfeit_team_id, m.veto, m.map_scores, e.game_mode, m.updated_at
             FROM matches m JOIN events e ON e.id = m.event_id
            WHERE m.status = 'completed' AND m.is_bye = 0 AND m.id != ?2 AND m.team1_id IS NOT NULL AND m.team2_id IS NOT NULL
              AND (m.team1_id IN (SELECT value FROM json_each(?1)) OR m.team2_id IN (SELECT value FROM json_each(?1)))
            ORDER BY m.updated_at DESC, m.id DESC LIMIT 1000`,
        )
        .bind(idList, match.id)
        .all<Played>(),
      db.prepare("SELECT team_id, seed, playoff_seed, group_no FROM event_teams WHERE event_id = ?").bind(event.id)
        .all<{ team_id: number; seed: number | null; playoff_seed: number | null; group_no: number | null }>(),
      // Who is expected to play: the tournament picks, else each team's active roster (starters, then subs).
      db
        .prepare(
          `SELECT p.team_id, u.id, u.username, u.ign, u.avatar_at, 'starter' AS role FROM event_players p JOIN users u ON u.id = p.user_id
            WHERE p.event_id = ? AND p.team_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(event.id, idList)
        .all<{ team_id: number; id: number; username: string; ign: string | null; avatar_at: number | null; role: string }>(),
      db
        .prepare(
          `SELECT m.team_id, u.id, u.username, u.ign, u.avatar_at, m.roster_role AS role FROM team_members m JOIN users u ON u.id = m.user_id
            WHERE m.team_id IN (SELECT value FROM json_each(?)) AND m.roster_role IS NOT NULL
            ORDER BY CASE m.roster_role WHEN 'starter' THEN 0 ELSE 1 END, u.username`,
        )
        .bind(idList)
        .all<{ team_id: number; id: number; username: string; ign: string | null; avatar_at: number | null; role: string }>(),
    ]);
    const played = playedRows.results;
    const sides = ids.map((id) => sideRows.results.find((t) => t.id === id)).filter((t): t is Side => !!t);
    if (sides.length < 2) return c.json({ ready: false, reason: "Both teams aren't known yet." });

    // Lineups. A 1v1 entry is its one player.
    const lineup = new Map<number, { id: number; username: string; ign: string | null; avatar_at: number | null; role: string }[]>();
    for (const s of sides) {
      if (s.solo_user_id) {
        lineup.set(s.id, [{ id: s.solo_user_id, username: s.name, ign: null, avatar_at: s.solo_avatar_at, role: "starter" }]);
        continue;
      }
      const picked = picks.results.filter((p) => p.team_id === s.id);
      lineup.set(s.id, picked.length ? picked : roster.results.filter((p) => p.team_id === s.id));
    }

    // Confirmed stats for those players (all teams they played for), in this match's mode when it has only one.
    const single = MODES.includes(event.game_mode as Mode) ? (event.game_mode as Mode) : null;
    const userIds = [...lineup.values()].flat().map((p) => p.id);
    const statRows = userIds.length
      ? (
          await db
            .prepare(`SELECT s.user_id, ${totals("s")} FROM player_map_stats s WHERE s.user_id IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR s.mode = ?2) GROUP BY s.user_id`)
            .bind(JSON.stringify(userIds), single)
            .all<Record<string, number> & { user_id: number }>()
        ).results
      : [];
    const statsOf = new Map(statRows.map((r) => [r.user_id, r]));
    if (sides.some((s) => s.solo_user_id)) {
      const igns = await db.prepare("SELECT id, ign FROM users WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(userIds)).all<{ id: number; ign: string | null }>();
      for (const p of [...lineup.values()].flat()) p.ign = igns.results.find((r) => r.id === p.id)?.ign ?? p.ign;
    }

    // This event: league table place (with group and points) or tournament seed.
    let tables: Awaited<ReturnType<typeof groupStandings>> | null = null;
    if (event.kind === "league") {
      const all = (await db.prepare("SELECT * FROM matches WHERE event_id = ?").bind(event.id).all<MatchRow>()).results;
      tables = groupStandings(event, eventTeams.results, all, await leagueRules(db, event));
    }

    const teams = sides.map((s) => {
      const mine = played.filter((m) => m.team1_id === s.id || m.team2_id === s.id);
      const { record, modes, best_maps, streak } = teamRecord(s.id, mine);
      const here = teamRecord(s.id, mine.filter((m) => m.event_id === event.id)).record;
      const et = eventTeams.results.find((t) => t.team_id === s.id);
      let standing: { place: number; of: number; group: number | null; points: number | null } | null = null;
      if (tables) {
        for (const g of tables) {
          const i = g.standings.findIndex((r) => r.team_id === s.id);
          if (i >= 0) standing = { place: i + 1, of: g.standings.length, group: (event.groups || 1) > 1 ? g.group : null, points: g.standings[i].points ?? null };
        }
      }
      const seed = event.kind === "league" ? (match.stage === "playoff" ? et?.playoff_seed ?? null : null) : et?.seed ?? null;
      const form = mine.slice(0, FORM).map((m) => {
        const first = m.team1_id === s.id;
        const opp = first ? m.team2_id : m.team1_id;
        return { match_id: m.id, won: m.winner_id === s.id, score: `${(first ? m.score1 : m.score2) ?? 0}-${(first ? m.score2 : m.score1) ?? 0}`, opponent_id: opp, forfeit: m.forfeit_team_id !== null, event_name: m.event_name, at: m.updated_at };
      });
      const players = (lineup.get(s.id) ?? []).map((p) => ({ ...p, stats: statsOf.get(p.id) ?? null }));
      return { id: s.id, name: s.name, tag: s.tag, logo_at: s.logo_at, solo_user_id: s.solo_user_id, solo_avatar_at: s.solo_avatar_at, record, event_record: here, standing, seed, form, streak, modes, best_maps, players };
    });

    // Names of the opponents in the form lists.
    const oppIds = [...new Set(teams.flatMap((t) => t.form.map((f) => f.opponent_id)))];
    const opps = new Map(
      (
        await db
          .prepare(`SELECT t.id, COALESCE(su.username, t.name) AS name, t.tag FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id WHERE t.id IN (SELECT value FROM json_each(?))`)
          .bind(JSON.stringify(oppIds))
          .all<{ id: number; name: string; tag: string }>()
      ).results.map((t) => [t.id, t]),
    );
    const teamsOut = teams.map((t) => ({ ...t, form: t.form.map(({ opponent_id, ...f }) => ({ ...f, opponent: opps.get(opponent_id) ?? null })) }));

    // Head-to-head: every finished match between these two.
    const meetings = played.filter((m) => (m.team1_id === ids[0] && m.team2_id === ids[1]) || (m.team1_id === ids[1] && m.team2_id === ids[0]));
    const h2h = {
      played: meetings.length,
      wins: Object.fromEntries(ids.map((id) => [id, meetings.filter((m) => m.winner_id === id).length])),
      maps: Object.fromEntries(ids.map((id) => [id, meetings.reduce((n, m) => n + ((m.team1_id === id ? m.score1 : m.score2) ?? 0), 0)])),
      matches: meetings.slice(0, MEETINGS).map((m) => ({
        match_id: m.id,
        event_id: m.event_id,
        event_name: m.event_name,
        where: matchWhere(m.kind, m),
        winner_id: m.winner_id,
        // Scores in this match's team order.
        score: { [m.team1_id]: m.score1 ?? 0, [m.team2_id]: m.score2 ?? 0 },
        forfeit: m.forfeit_team_id !== null,
        at: m.updated_at,
      })),
    };

    return c.json({
      ready: true,
      upcoming: match.status === "pending",
      single_mode: single,
      mode_names: MODE_NAMES,
      teams: teamsOut,
      h2h,
      storylines: storylines(event, match, teams, h2h, meetings),
    });
  }),
);

type TeamOut = {
  id: number; tag: string; solo_user_id: number | null; name: string;
  record: ReturnType<typeof teamRecord>["record"]; event_record: ReturnType<typeof teamRecord>["record"];
  streak: { type: "W" | "L"; n: number } | null; standing: { place: number; of: number; group: number | null; points: number | null } | null;
  seed: number | null; form: { won: boolean }[]; modes: Record<Mode, { won: number; lost: number }>;
  players: { username: string; ign: string | null; stats: Record<string, number> | null }[];
};

/** Short, factual talking points for casters, built from the numbers above. */
function storylines(event: EventRow, match: MatchRow, teams: TeamOut[], h2h: { played: number; wins: Record<number, number> }, meetings: Played[]) {
  const out: string[] = [];
  const nm = (t: TeamOut) => (t.solo_user_id ? t.name : t.tag);
  const [a, b] = teams;
  // Stakes.
  const elim = event.kind === "tournament" || match.stage === "playoff";
  if (elim) {
    if (match.bracket === "GF") out.push("It's the grand final: the winner takes the title.");
    else if (match.label === "Final") out.push("It's the final: the winner takes the title.");
    else if (event.playoff_format === "single" || match.bracket === "L") out.push("Win or go home: the loser is out.");
    else if (match.bracket === "W") out.push("The loser drops to the losers bracket and gets one more life.");
  }
  if (a.seed && b.seed) out.push(`No. ${a.seed} seed ${nm(a)} against No. ${b.seed} seed ${nm(b)}.`);
  // Past meetings.
  if (!h2h.played) out.push(`First ever meeting between ${nm(a)} and ${nm(b)}.`);
  else {
    const wa = h2h.wins[a.id] ?? 0, wb = h2h.wins[b.id] ?? 0;
    const last = meetings[0];
    const lastW = teams.find((t) => t.id === last.winner_id);
    const lastL = teams.find((t) => t.id !== last.winner_id);
    const sc = lastW && last.team1_id === lastW.id ? `${last.score1}-${last.score2}` : `${last.score2}-${last.score1}`;
    if (wa === wb) out.push(`The head-to-head is level at ${wa}-${wb}.`);
    else out.push(`${nm(wa > wb ? a : b)} leads the head-to-head ${Math.max(wa, wb)}-${Math.min(wa, wb)}.`);
    if (lastW && lastL) out.push(`${nm(lastW)} won the last meeting ${sc}${last.forfeit_team_id !== null ? " by forfeit" : ""} (${last.event_name}). ${nm(lastL)} will want that one back.`);
  }
  for (const t of teams) {
    // Debut, streaks and form.
    if (!t.record.played) out.push(`${nm(t)} plays ${t.solo_user_id ? "their" : "its"} first match on the site.`);
    else if (t.streak && t.streak.n >= 3) out.push(t.streak.type === "W" ? `${nm(t)} has won ${t.streak.n} in a row.` : `${nm(t)} has lost ${t.streak.n} in a row and needs a result.`);
    else if (t.form.length >= 4) {
      const w = t.form.filter((f) => f.won).length;
      out.push(`${nm(t)} is ${w}-${t.form.length - w} in ${t.solo_user_id ? "their" : "its"} last ${t.form.length}.`);
    }
    // This event.
    if (t.standing && t.event_record.played) {
      const where = t.standing.group ? ` in Group ${String.fromCharCode(64 + t.standing.group)}` : "";
      out.push(`${nm(t)} sits ${ordinal(t.standing.place)} of ${t.standing.of}${where} at ${t.event_record.wins}-${t.event_record.losses}${t.standing.points !== null ? ` with ${t.standing.points} points` : ""}.`);
    } else if (t.event_record.played >= 2 && !t.event_record.losses) out.push(`${nm(t)} hasn't dropped a match in this event (${t.event_record.wins}-0).`);
    // Best mode (all-modes events only).
    if (!MODES.includes(event.game_mode as Mode)) {
      const best = MODES.map((m) => ({ m, ...t.modes[m] })).filter((x) => x.won + x.lost >= 4).sort((x, y) => y.won / (y.won + y.lost) - x.won / (x.won + x.lost))[0];
      if (best && best.won > best.lost) out.push(`${nm(t)}'s best mode is ${MODE_NAMES[best.m]} (${best.won}-${best.lost} in maps).`);
    }
    // Player to watch.
    if (!t.solo_user_id) {
      const star = t.players.filter((p) => p.stats && p.stats.maps >= MIN_MAPS_FOR_STAR).sort((x, y) => (y.stats!.kills / Math.max(1, y.stats!.deaths)) - (x.stats!.kills / Math.max(1, x.stats!.deaths)))[0];
      if (star) out.push(`Player to watch for ${nm(t)}: ${star.ign || star.username}, ${kdText(star.stats!.kills, star.stats!.deaths)} K/D over ${star.stats!.maps} maps.`);
    } else {
      const p = t.players[0];
      if (p?.stats && p.stats.maps >= MIN_MAPS_FOR_STAR) out.push(`${p.ign || p.username} comes in with a ${kdText(p.stats.kills, p.stats.deaths)} K/D over ${p.stats.maps} maps.`);
    }
  }
  return out;
}
