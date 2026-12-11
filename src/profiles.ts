import { Hono } from "hono";
import { REQUIRE_ACTIVISION_ID, isBanned, requireUser } from "./auth";
import { friendState } from "./friends";
import { isLive } from "./twitch";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";
import { siteAlert } from "./sitediscord";

/** Page sizes for match history lists (profiles, and 8s history in eights.ts). */
export const PER_PAGE = [5, 10, 25, 50];

// Public player profiles (/player?u=<username>): anyone can view them, logged in or not.
// Email addresses and ban reasons are never shown here.

export const profiles = new Hono<AppEnv>();

export const PLATFORMS = { playstation: "PlayStation", xbox: "Xbox", pc: "PC" } as const;
export const PLAY_ROLES = { smg: "SMG", ar: "AR", flex: "Flex" } as const;
const MAX_BIO = 300;

/**
 * Game IDs on profiles, so opponents can check who is really in the lobby (fewer smurfs and ringers).
 * Each one can only belong to one player.
 */
export const GAME_IDS = {
  activision_id: {
    label: "Activision ID",
    re: /^[\p{L}\p{N}_.-][\p{L}\p{N} _.-]{1,19}#\d{4,9}$/u,
    help: "An Activision ID looks like Name#1234567 (find it in Call of Duty under Social, or on your Activision account).",
    example: "Prodiggity#1234567",
  },
  psn_id: { label: "PlayStation Network ID", re: /^[A-Za-z][A-Za-z0-9_-]{2,15}$/, help: "PSN IDs are 3 to 16 letters, numbers, dashes or underscores, starting with a letter.", example: "Prodiggity" },
  xbox_gamertag: { label: "Xbox Gamertag", re: /^[A-Za-z][A-Za-z0-9 ]{0,14}(#\d{1,4})?$/, help: "Xbox Gamertags are up to 15 letters, numbers or spaces, starting with a letter (plus #1234 if yours has one).", example: "Prodiggity" },
  battlenet_id: { label: "Battle.net BattleTag", re: /^[\p{L}][\p{L}\p{N}]{2,11}#\d{4,6}$/u, help: "A BattleTag looks like Name#1234.", example: "Prodiggity#1234" },
  steam_id: { label: "Steam friend code", re: /^\d{6,10}$/, help: "Your Steam friend code is the 6 to 10 digit number under Friends > Add a Friend.", example: "123456789" },
} as const;
export type GameIdKey = keyof typeof GAME_IDS;
const GAME_ID_KEYS = Object.keys(GAME_IDS) as GameIdKey[];

/** Whether a player is playing in a league or tournament right now (game IDs are locked then). */
async function playingNow(db: D1Database, userId: number) {
  return !!(await db
    .prepare(
      `SELECT 1 AS x FROM team_members m JOIN event_teams et ON et.team_id = m.team_id JOIN events e ON e.id = et.event_id
        WHERE m.user_id = ?1 AND m.roster_role IS NOT NULL AND e.status = 'in_progress'
       UNION
       SELECT 1 FROM event_players p JOIN events e ON e.id = p.event_id WHERE p.user_id = ?1 AND e.status = 'in_progress'
       LIMIT 1`,
    )
    .bind(userId)
    .first());
}
/** How many past teams a profile lists. */
const MAX_PAST_TEAMS = 5;
const HANDLE = {
  twitch: { re: /^[A-Za-z0-9_]{3,25}$/, help: "Twitch names are 3 to 25 letters, numbers or underscores." },
  youtube: { re: /^[A-Za-z0-9._-]{3,30}$/, help: "YouTube handles are 3 to 30 letters, numbers, dots, dashes or underscores." },
  x_handle: { re: /^[A-Za-z0-9_]{1,15}$/, help: "X handles are 1 to 15 letters, numbers or underscores." },
} as const;

interface MatchRow {
  id: number;
  event_id: number;
  round: number;
  team1_id: number | null;
  team2_id: number | null;
  score1: number | null;
  score2: number | null;
  winner_id: number | null;
  is_bye: number;
  status: string;
  updated_at: number;
  stage: string | null;
  bracket: string | null;
  label: string | null;
}

/** A spell on a team: from joined_at until left_at (null = still on it). */
export interface Stint {
  team_id: number;
  joined_at: number;
  left_at: number | null;
}

function teamAt(stints: Stint[], teamIds: (number | null)[], at: number) {
  return teamIds.find((id) => id !== null && stints.some((s) => s.team_id === id && s.joined_at <= at && (s.left_at === null || s.left_at >= at))) ?? null;
}

/**
 * Where each team finished in a finished event: 1 (champion), 2 (runner-up), 3 (third, double
 * elimination), 4 (top 4) or 8 (top 8). Leagues without playoffs only have a champion.
 */
export function placements(kind: string, championId: number | null, matches: MatchRow[]) {
  const out = new Map<number, number>();
  if (championId) out.set(championId, 1);
  const elim = matches.filter((m) => (kind === "tournament" ? true : m.stage === "playoff"));
  const decided = elim.filter((m) => m.status === "completed" && !m.is_bye && m.team1_id && m.team2_id);
  const loser = (m: MatchRow) => (m.winner_id === m.team1_id ? m.team2_id : m.team1_id);
  const last = [...decided].sort((a, b) => b.round - a.round)[0];
  if (last) {
    const l = loser(last);
    if (l && !out.has(l)) out.set(l, 2);
  }
  // Single-elimination tournaments: semifinal and quarterfinal losers. (Double elimination uses "Losers Final" below.)
  if (kind === "tournament" && elim.length && !matches.some((m) => m.stage === "playoff")) {
    const finalRound = Math.max(...elim.map((m) => m.round));
    for (const m of decided) {
      const l = loser(m);
      if (!l || out.has(l)) continue;
      if (m.round === finalRound - 1) out.set(l, 4);
      else if (m.round === finalRound - 2) out.set(l, 8);
    }
  }
  for (const m of decided) {
    if (m.label === "Losers Final") {
      const l = loser(m);
      if (l && !out.has(l)) out.set(l, 3);
    }
  }
  return out;
}

/** Every spell a player has had on a team: current teams plus their team history. */
export async function playerStints(db: D1Database, userId: number): Promise<Stint[]> {
  const [current, history] = await Promise.all([
    db.prepare("SELECT team_id, joined_at FROM team_members WHERE user_id = ?").bind(userId).all<{ team_id: number; joined_at: number }>(),
    db.prepare("SELECT team_id, joined_at, left_at FROM team_history WHERE user_id = ?").bind(userId).all<Stint>(),
  ]);
  return [...current.results.map((t) => ({ team_id: t.team_id, joined_at: t.joined_at, left_at: null })), ...history.results];
}

export interface CreditedMatch {
  m: MatchRow & { event_name: string; kind: string; team_size: number; forfeit_team_id: number | null };
  mine: number; // the team they played for
  us: number; // maps won
  them: number; // maps lost
  won: boolean;
}
export interface Trophy {
  event_id: number;
  event_name: string;
  kind: string;
  team_size: number;
  place: number;
  at: number;
}

/**
 * A player's finished league and tournament matches (newest first) and trophies, by the profile
 * rules: matches saved with who played credit those players; tournaments with picks credit the
 * picked players; older matches credit whoever was on the team at the time.
 */
export async function playerHistory(db: D1Database, userId: number, stints: Stint[]) {
  // Tournaments record which players competed for each entry (event_players). In those events only
  // the picked players get the record, maps and trophies; leagues and older events count everyone
  // who was on the team at the time.
  const picked = (
    await db.prepare("SELECT event_id, team_id FROM event_players WHERE user_id = ?").bind(userId).all<{ event_id: number; team_id: number }>()
  ).results;
  const myPick = new Map(picked.map((r) => [r.event_id, r.team_id]));
  const teamIds = [...new Set([...stints.map((s) => s.team_id), ...picked.map((r) => r.team_id)])];

  // Matches count for a player if they were on that team when the result came in.
  const record = { wins: 0, losses: 0, maps_won: 0, maps_lost: 0 };
  const credited: CreditedMatch[] = [];
  let trophies: Trophy[] = [];
  if (!teamIds.length) return { credited, trophies, record };
  const list = JSON.stringify(teamIds);
  const rows = await db
    .prepare(
      `SELECT m.id, m.event_id, m.round, m.team1_id, m.team2_id, m.score1, m.score2, m.winner_id, m.is_bye, m.status, m.updated_at,
              m.stage, m.bracket, m.label, m.forfeit_team_id, e.name AS event_name, e.kind, e.team_size
         FROM matches m JOIN events e ON e.id = m.event_id
        WHERE m.status = 'completed' AND m.is_bye = 0
          AND (m.team1_id IN (SELECT value FROM json_each(?1)) OR m.team2_id IN (SELECT value FROM json_each(?1)))
        ORDER BY m.updated_at DESC LIMIT 2000`,
    )
    .bind(list)
    .all<CreditedMatch["m"]>();
  const pickEvents = new Set(
    (
      await db
        .prepare("SELECT DISTINCT event_id FROM event_players WHERE event_id IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify([...new Set(rows.results.map((m) => m.event_id))]))
        .all<{ event_id: number }>()
    ).results.map((r) => r.event_id),
  );
  const creditedTeam = (eventId: number, teams: (number | null)[], at: number) => {
    if (!pickEvents.has(eventId)) return teamAt(stints, teams, at);
    const t = myPick.get(eventId);
    return t !== undefined && teams.includes(t) ? t : null;
  };
  // Matches finished since match pages came in save exactly who played (subs included): those
  // credit only the players saved. Older matches use the rules above.
  const matchIds = JSON.stringify(rows.results.map((m) => m.id));
  const [savedRows, mySaved] = await Promise.all([
    db.prepare("SELECT DISTINCT match_id FROM match_players WHERE match_id IN (SELECT value FROM json_each(?))").bind(matchIds).all<{ match_id: number }>(),
    db
      .prepare("SELECT match_id, team_id FROM match_players WHERE user_id = ? AND match_id IN (SELECT value FROM json_each(?))")
      .bind(userId, matchIds)
      .all<{ match_id: number; team_id: number }>(),
  ]);
  const saved = new Set(savedRows.results.map((r) => r.match_id));
  const playedFor = new Map(mySaved.results.map((r) => [r.match_id, r.team_id]));
  for (const m of rows.results) {
    const mine = saved.has(m.id) ? playedFor.get(m.id) ?? null : creditedTeam(m.event_id, [m.team1_id, m.team2_id], m.updated_at);
    if (mine === null) continue;
    const first = mine === m.team1_id;
    const [us, them] = first ? [m.score1 ?? 0, m.score2 ?? 0] : [m.score2 ?? 0, m.score1 ?? 0];
    const won = m.winner_id === mine;
    record.wins += won ? 1 : 0;
    record.losses += won ? 0 : 1;
    record.maps_won += us;
    record.maps_lost += them;
    credited.push({ m, mine, us, them, won });
  }

  // Trophies: finished events where the player's team placed, counted if they were on it at the end.
  const eventIds = [...new Set(rows.results.map((m) => m.event_id))];
  if (eventIds.length) {
    const evs = await db
      .prepare(
        `SELECT e.id, e.name, e.kind, e.team_size, e.champion_id FROM events e
          WHERE e.status = 'completed' AND e.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(eventIds))
      .all<{ id: number; name: string; kind: string; team_size: number; champion_id: number | null }>();
    for (const e of evs.results) {
      const all = await db
        .prepare("SELECT id, event_id, round, team1_id, team2_id, score1, score2, winner_id, is_bye, status, updated_at, stage, bracket, label FROM matches WHERE event_id = ?")
        .bind(e.id)
        .all<MatchRow>();
      const finishedAt = Math.max(...all.results.map((m) => m.updated_at));
      for (const [teamId, place] of placements(e.kind, e.champion_id, all.results)) {
        if (creditedTeam(e.id, [teamId], finishedAt) === null) continue;
        trophies.push({ event_id: e.id, event_name: e.name, kind: e.kind, team_size: e.team_size, place, at: finishedAt });
      }
    }
    trophies = trophies.sort((a, b) => a.place - b.place || b.at - a.at);
  }
  return { credited, trophies, record };
}

// ---- View a player's profile (public) ----
profiles.get("/players/:username", async (c) => {
  const db = c.env.DB;
  const viewer = c.get("user");
  const p = await db
    .prepare(
      `SELECT id, username, ign, avatar_at, created_at, bio, platform, play_role, twitch, youtube, x_handle, looking_for_team, banned_until, is_partner, twitch_live_at,
              activision_id, psn_id, xbox_gamertag, battlenet_id, steam_id, is_caster, can_host_leagues, can_host_tournaments,
              (SELECT name FROM staff_roles r WHERE r.id = users.staff_role_id) AS staff_role
         FROM users WHERE username = ?`,
    )
    .bind(c.req.param("username"))
    .first<{
      id: number; username: string; ign: string | null; avatar_at: number | null; created_at: number; bio: string | null;
      platform: string | null; play_role: string | null; twitch: string | null; youtube: string | null; x_handle: string | null;
      looking_for_team: number; banned_until: number | null; is_partner: number; twitch_live_at: number | null;
      is_caster: number; can_host_leagues: number; can_host_tournaments: number; staff_role: string | null;
    } & Record<GameIdKey, string | null>>();
  if (!p) return fail(c, 404, "Player not found.");

  const [current, history] = await Promise.all([
    db
      .prepare(
        `SELECT t.id, t.name, t.tag, t.logo_at, t.owner_id, t.captain_id, t.coach_id, m.roster_role, m.joined_at
           FROM team_members m JOIN teams t ON t.id = m.team_id
          WHERE m.user_id = ? ORDER BY m.joined_at`,
      )
      .bind(p.id)
      .all<{ id: number; name: string; tag: string; logo_at: number | null; owner_id: number; captain_id: number; coach_id: number | null; roster_role: string | null; joined_at: number }>(),
    db
      .prepare("SELECT team_id, team_name, team_tag, role, joined_at, left_at FROM team_history WHERE user_id = ? ORDER BY left_at DESC LIMIT 50")
      .bind(p.id)
      .all<{ team_id: number; team_name: string; team_tag: string; role: string; joined_at: number; left_at: number }>(),
  ]);

  const teams = current.results.map((t) => ({
    id: t.id,
    name: t.name,
    tag: t.tag,
    logo_at: t.logo_at,
    joined_at: t.joined_at,
    roles: [
      t.owner_id === p.id ? "Owner" : null,
      t.captain_id === p.id ? "Captain" : null,
      t.coach_id === p.id ? "Coach" : null,
      t.roster_role === "starter" ? "Starter" : t.roster_role === "sub" ? "Sub" : null,
    ].filter(Boolean),
  }));
  const stints: Stint[] = [
    ...current.results.map((t) => ({ team_id: t.id, joined_at: t.joined_at, left_at: null })),
    ...history.results.map((h) => ({ team_id: h.team_id, joined_at: h.joined_at, left_at: h.left_at })),
  ];
  const { credited, trophies, record } = await playerHistory(db, p.id, stints);
  // Recent matches are paged: ?per=5|10|25|50 (default 5) and ?page=1, 2, ...
  const per = PER_PAGE.includes(Number(c.req.query("per"))) ? Number(c.req.query("per")) : PER_PAGE[0];
  const page = Math.max(1, Math.floor(Number(c.req.query("page")) || 1));
  const pageRows = credited.slice((page - 1) * per, page * per);
  const names = pageRows.length
    ? await db
        .prepare(
          `SELECT t.id, COALESCE(su.username, t.name) AS name, t.tag FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id WHERE t.id IN (
             SELECT team1_id FROM matches WHERE id IN (SELECT value FROM json_each(?1))
             UNION SELECT team2_id FROM matches WHERE id IN (SELECT value FROM json_each(?1)))`,
        )
        .bind(JSON.stringify(pageRows.map((x) => x.m.id)))
        .all<{ id: number; name: string; tag: string }>()
    : { results: [] };
  const teamName = new Map(names.results.map((t) => [t.id, t]));
  const recentTotal = credited.length;
  const recent = pageRows.map(({ m, mine, us, them, won }) => {
    const opp = m.team1_id === mine ? m.team2_id : m.team1_id;
    return {
      match_id: m.id,
      event_id: m.event_id,
      event_name: m.event_name,
      stage: m.label ?? (m.kind === "league" ? "League match" : null),
      team: teamName.get(mine) ?? null,
      opponent: opp ? teamName.get(opp) ?? null : null,
      score: `${us}-${them}`,
      won,
      at: m.updated_at,
    };
  });

  // Events their teams are in (for tournaments, only the ones they were picked to play), plus 1v1s.
  const active = (
    await db
      .prepare(
        `SELECT e.id, e.name, e.kind, et.team_id, e.logo_at, e.series_id, (SELECT logo_at FROM series WHERE id = e.series_id) AS series_logo_at
           FROM event_teams et JOIN events e ON e.id = et.event_id
          WHERE e.status IN ('registration', 'in_progress')
            AND ((et.team_id IN (SELECT value FROM json_each(?1))
                  AND NOT EXISTS (SELECT 1 FROM event_players x WHERE x.event_id = e.id AND x.team_id = et.team_id))
              OR EXISTS (SELECT 1 FROM event_players p WHERE p.event_id = e.id AND p.team_id = et.team_id AND p.user_id = ?2))
          ORDER BY e.status DESC, e.id DESC`,
      )
      .bind(JSON.stringify(teams.map((t) => t.id)), p.id)
      .all<{ id: number; name: string; kind: string; team_id: number; logo_at: number | null; series_id: number | null; series_logo_at: number | null }>()
  ).results;
  const eventStatus = active.length
    ? new Map(
        (
          await db
            .prepare("SELECT id, status FROM events WHERE id IN (SELECT value FROM json_each(?))")
            .bind(JSON.stringify(active.map((a) => a.id)))
            .all<{ id: number; status: string }>()
        ).results.map((e) => [e.id, e.status]),
      )
    : new Map();

  // Team owners looking at someone else's profile can invite them to one of their teams.
  let inviteTeams: { id: number; name: string; tag: string }[] = [];
  if (viewer && viewer.id !== p.id) {
    inviteTeams = (
      await db
        .prepare(
          `SELECT t.id, t.name, t.tag FROM teams t
            WHERE t.owner_id = ? AND t.solo_user_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = t.id AND m.user_id = ?)
              AND NOT EXISTS (SELECT 1 FROM team_invites i WHERE i.team_id = t.id AND i.user_id = ?)
            ORDER BY t.name`,
        )
        .bind(viewer.id, p.id, p.id)
        .all<{ id: number; name: string; tag: string }>()
    ).results;
  }

  return c.json({
    player: {
      id: p.id,
      username: p.username,
      ign: p.ign,
      avatar_at: p.avatar_at,
      joined_at: p.created_at,
      bio: p.bio,
      platform: p.platform ? PLATFORMS[p.platform as keyof typeof PLATFORMS] ?? null : null,
      play_role: p.play_role ? PLAY_ROLES[p.play_role as keyof typeof PLAY_ROLES] ?? null : null,
      socials: { twitch: p.twitch, youtube: p.youtube, x: p.x_handle },
      // Live on Twitch right now (null when the site can't tell: no Twitch app keys).
      twitch_live: p.twitch ? isLive(c.env, p.twitch_live_at) : null,
      // Only the IDs they've filled in, in the order of GAME_IDS, with their labels.
      game_ids: GAME_ID_KEYS.filter((k) => p[k]).map((k) => ({ key: k, label: GAME_IDS[k].label, value: p[k] })),
      looking_for_team: !!p.looking_for_team,
      partner: !!p.is_partner, // partnered host
      // Apply page badges: staff role name, Caster, and Host (approved hosts who aren't partners).
      staff_role: p.staff_role,
      caster: !!p.is_caster,
      host: !p.is_partner && (!!p.can_host_leagues || !!p.can_host_tournaments),
      banned: isBanned(p.banned_until), // the reason stays private
    },
    teams,
    // Only the 5 most recent past teams, each team once (its latest spell).
    past_teams: history.results.filter((h, i, all) => all.findIndex((x) => x.team_id === h.team_id) === i).slice(0, MAX_PAST_TEAMS),
    record,
    recent_matches: recent,
    recent_total: recentTotal,
    trophies,
    active_events: active.map((a) => ({ ...a, status: eventStatus.get(a.id) ?? "in_progress" })),
    viewer: {
      logged_in: !!viewer,
      is_self: !!viewer && viewer.id === p.id,
      invite_teams: inviteTeams,
      // Friends, request sent, request received, blocked, or none (null when logged out or your own profile).
      friend: viewer && viewer.id !== p.id ? await friendState(db, viewer.id, p.id) : null,
    },
  });
});

// ---- Your own profile details, for the Settings page ----
profiles.get("/me/profile", requireUser, async (c) => {
  const user = c.get("user")!;
  const row = await c.env.DB.prepare("SELECT bio, platform, play_role, twitch, twitch_embed, youtube, x_handle, looking_for_team, show_online FROM users WHERE id = ?")
    .bind(user.id)
    .first<Record<string, unknown>>();
  return c.json({ profile: { ...row, looking_for_team: !!row?.looking_for_team, show_online: !!row?.show_online, twitch_embed: !!row?.twitch_embed }, platforms: PLATFORMS, play_roles: PLAY_ROLES });
});

profiles.put("/me/profile", requireUser, async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const text = (v: unknown) => {
    const s = String(v ?? "").trim();
    return s === "" ? null : s;
  };
  const bio = text(body.bio);
  if (bio && bio.length > MAX_BIO) return fail(c, 400, `Bio can be at most ${MAX_BIO} characters.`);
  const platform = text(body.platform);
  if (platform && !(platform in PLATFORMS)) return fail(c, 400, "Choose PlayStation, Xbox or PC.");
  const playRole = text(body.play_role);
  if (playRole && !(playRole in PLAY_ROLES)) return fail(c, 400, "Choose a role from the list.");
  const handles: Record<string, string | null> = {};
  for (const key of Object.keys(HANDLE) as (keyof typeof HANDLE)[]) {
    // Accept a pasted link or "@name" and keep just the name.
    let v = text(body[key]);
    if (v) v = v.replace(/^https?:\/\/(www\.)?(twitch\.tv|youtube\.com|x\.com|twitter\.com)\//i, "").replace(/^@/, "").replace(/\/.*$/, "");
    if (v && !HANDLE[key].re.test(v)) return fail(c, 400, HANDLE[key].help);
    handles[key] = v || null;
  }
  const was = await c.env.DB.prepare("SELECT looking_for_team FROM users WHERE id = ?").bind(user.id).first<{ looking_for_team: number }>();
  const looking = body.looking_for_team === true;
  // A new Twitch name starts as offline until the next check with Twitch.
  await c.env.DB.prepare(
    `UPDATE users SET bio = ?1, platform = ?2, play_role = ?3,
       twitch_live_at = CASE WHEN lower(COALESCE(twitch, '')) = lower(COALESCE(?4, '')) THEN twitch_live_at END,
       twitch = ?4, youtube = ?5, x_handle = ?6, looking_for_team = ?7,
       show_online = COALESCE(?8, show_online), twitch_embed = COALESCE(?9, twitch_embed) WHERE id = ?10`,
  )
    .bind(bio, platform, playRole, handles.twitch, handles.youtube, handles.x_handle, body.looking_for_team === true ? 1 : 0,
      typeof body.show_online === "boolean" ? Number(body.show_online) : null,
      typeof body.twitch_embed === "boolean" ? Number(body.twitch_embed) : null, user.id)
    .run();
  // Free agents are posted in the site's Discord server (#free-agents), banned players never.
  // Switching off edits that post; switching back on within a day brings it back instead of posting again.
  if (!!was?.looking_for_team !== looking && (!looking || !isBanned(user.banned_until)))
    await siteAlert(c.env.DB, "freeagents", user.id, looking ? "on" : "off").run();
  return c.json({ ok: true });
});

// ---- Your game IDs (Settings > Game IDs) ----
profiles.get("/me/game-ids", requireUser, async (c) => {
  const user = c.get("user")!;
  const row = await c.env.DB.prepare(`SELECT ${GAME_ID_KEYS.join(", ")} FROM users WHERE id = ?`).bind(user.id).first<Record<GameIdKey, string | null>>();
  return c.json({
    ids: row,
    fields: GAME_ID_KEYS.map((k) => ({ key: k, label: GAME_IDS[k].label, help: GAME_IDS[k].help, example: GAME_IDS[k].example })),
    required: REQUIRE_ACTIVISION_ID ? ["activision_id"] : [],
    locked: await playingNow(c.env.DB, user.id),
  });
});

profiles.put("/me/game-ids", requireUser, async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const db = c.env.DB;
  const current = await db.prepare(`SELECT ${GAME_ID_KEYS.join(", ")} FROM users WHERE id = ?`).bind(user.id).first<Record<GameIdKey, string | null>>();
  const next: Record<string, string | null> = {};
  for (const k of GAME_ID_KEYS) {
    const v = String(body[k] ?? "").trim().replace(/\s+/g, " ").replace(/\s*#\s*/, "#");
    if (v && !GAME_IDS[k].re.test(v)) return fail(c, 400, GAME_IDS[k].help);
    next[k] = v || null;
  }
  const changed = GAME_ID_KEYS.filter((k) => (next[k] ?? "") !== (current?.[k] ?? ""));
  if (!changed.length) return c.json({ ok: true });
  // No swapping IDs mid-event: that's how ringers get in.
  if (await playingNow(db, user.id))
    return fail(c, 409, "You're playing in a league or tournament right now, so your game IDs are locked until it ends. Ask the host or a site admin if one is wrong.");
  for (const k of changed) {
    if (next[k] && (await db.prepare(`SELECT 1 AS x FROM users WHERE ${k} = ? COLLATE NOCASE AND id != ?`).bind(next[k], user.id).first()))
      return fail(c, 409, `Another player already uses that ${GAME_IDS[k].label}. If it's yours, tell a site admin.`);
  }
  try {
    await db
      .prepare(`UPDATE users SET ${GAME_ID_KEYS.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
      .bind(...GAME_ID_KEYS.map((k) => next[k]), user.id)
      .run();
  } catch {
    return fail(c, 409, "Another player already uses one of those IDs.");
  }
  return c.json({ ok: true });
});

// ---- Free agents: every player with "Looking for team" switched on ----
// Richard's choice: banned players are hidden while the ban lasts (set to false to list them with a badge).
const HIDE_BANNED_FREE_AGENTS = true;

profiles.get("/free-agents", async (c) => {
  const db = c.env.DB;
  const viewer = c.get("user");
  const all = (
    await db
      .prepare(
        `SELECT id, username, ign, avatar_at, bio, platform, play_role, banned_until, created_at
           FROM users
          WHERE looking_for_team = 1
          ORDER BY username COLLATE NOCASE`,
      )
      .all<{
        id: number; username: string; ign: string | null; avatar_at: number | null; bio: string | null;
        platform: string | null; play_role: string | null; banned_until: number | null; created_at: number;
      }>()
  ).results;
  const rows = HIDE_BANNED_FREE_AGENTS ? all.filter((p) => !isBanned(p.banned_until)) : all;

  // Current teams of each listed player, shown as tags.
  const teams = (
    await db
      .prepare(
        `SELECT m.user_id, t.id, t.tag FROM team_members m JOIN teams t ON t.id = m.team_id
          WHERE m.user_id IN (SELECT id FROM users WHERE looking_for_team = 1)`,
      )
      .all<{ user_id: number; id: number; tag: string }>()
  ).results;

  // Team owners can invite a free agent to any team of theirs the player isn't on or invited to yet.
  let myTeams: { id: number; name: string; tag: string }[] = [];
  const taken = new Set<string>();
  if (viewer) {
    myTeams = (
      await db.prepare("SELECT id, name, tag FROM teams WHERE owner_id = ? AND solo_user_id IS NULL ORDER BY name").bind(viewer.id).all<{ id: number; name: string; tag: string }>()
    ).results;
    if (myTeams.length) {
      const links = (
        await db
          .prepare(
            `SELECT team_id, user_id FROM team_members WHERE team_id IN (SELECT id FROM teams WHERE owner_id = ?1)
             UNION SELECT team_id, user_id FROM team_invites WHERE team_id IN (SELECT id FROM teams WHERE owner_id = ?1)`,
          )
          .bind(viewer.id)
          .all<{ team_id: number; user_id: number }>()
      ).results;
      for (const l of links) taken.add(`${l.team_id}:${l.user_id}`);
    }
  }

  return c.json({
    platforms: PLATFORMS,
    play_roles: PLAY_ROLES,
    logged_in: !!viewer,
    players: rows.map((p) => ({
      id: p.id,
      username: p.username,
      ign: p.ign,
      avatar_at: p.avatar_at,
      bio: p.bio,
      platform: p.platform && p.platform in PLATFORMS ? p.platform : null,
      play_role: p.play_role && p.play_role in PLAY_ROLES ? p.play_role : null,
      banned: isBanned(p.banned_until),
      joined_at: p.created_at,
      teams: teams.filter((t) => t.user_id === p.id).map((t) => ({ id: t.id, tag: t.tag })),
      is_self: !!viewer && viewer.id === p.id,
      invite_teams: viewer && viewer.id !== p.id ? myTeams.filter((t) => !taken.has(`${t.id}:${p.id}`)) : [],
    })),
  });
});

// ---- Public team profile (/team?id=N): anyone can view it, logged in or not ----
/** How many past members a team profile lists. */
const MAX_PAST_MEMBERS = 20;

profiles.get("/teams/:id/profile", async (c) => {
  const db = c.env.DB;
  const viewer = c.get("user");
  const teamId = Number(c.req.param("id"));
  if (!Number.isInteger(teamId) || teamId <= 0) return fail(c, 404, "Team not found.");
  const team = await db
    .prepare(
      `SELECT t.id, t.name, t.tag, t.logo_at, t.created_at, t.owner_id, t.captain_id, t.coach_id, su.username AS solo_username
         FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id WHERE t.id = ?`,
    )
    .bind(teamId)
    .first<{ id: number; name: string; tag: string; logo_at: number | null; created_at: number; owner_id: number; captain_id: number; coach_id: number | null; solo_username: string | null }>();
  if (!team) return fail(c, 404, "Team not found.");
  // A 1v1 entry is just one player: their player profile is the page to show.
  if (team.solo_username) return c.json({ solo_username: team.solo_username });

  const [members, past] = await Promise.all([
    db
      .prepare(
        `SELECT u.id, u.username, u.ign, u.avatar_at, u.platform, u.play_role, u.banned_until, m.roster_role, m.joined_at
           FROM team_members m JOIN users u ON u.id = m.user_id
          WHERE m.team_id = ?
          ORDER BY CASE m.roster_role WHEN 'starter' THEN 0 WHEN 'sub' THEN 1 ELSE 2 END, m.joined_at`,
      )
      .bind(team.id)
      .all<{ id: number; username: string; ign: string | null; avatar_at: number | null; platform: string | null; play_role: string | null; banned_until: number | null; roster_role: string | null; joined_at: number }>(),
    db
      .prepare(
        `SELECT h.user_id, u.username, u.ign, u.avatar_at, h.role, h.joined_at, h.left_at
           FROM team_history h JOIN users u ON u.id = h.user_id
          WHERE h.team_id = ? AND h.user_id NOT IN (SELECT user_id FROM team_members WHERE team_id = ?)
          ORDER BY h.left_at DESC LIMIT 200`,
      )
      .bind(team.id, team.id)
      .all<{ user_id: number; username: string; ign: string | null; avatar_at: number | null; role: string; joined_at: number; left_at: number }>(),
  ]);

  // Every finished match the team played (byes don't count).
  const played = (
    await db
      .prepare(
        `SELECT m.id, m.event_id, m.round, m.team1_id, m.team2_id, m.score1, m.score2, m.winner_id, m.is_bye, m.status, m.updated_at,
                m.stage, m.bracket, m.label, m.forfeit_team_id, e.name AS event_name, e.kind
           FROM matches m JOIN events e ON e.id = m.event_id
          WHERE m.status = 'completed' AND m.is_bye = 0 AND (m.team1_id = ?1 OR m.team2_id = ?1)
          ORDER BY m.updated_at DESC LIMIT 2000`,
      )
      .bind(team.id)
      .all<MatchRow & { event_name: string; kind: string; forfeit_team_id: number | null }>()
  ).results;
  const record = { wins: 0, losses: 0, maps_won: 0, maps_lost: 0 };
  for (const m of played) {
    const first = m.team1_id === team.id;
    const [us, them] = first ? [m.score1 ?? 0, m.score2 ?? 0] : [m.score2 ?? 0, m.score1 ?? 0];
    if (m.winner_id === team.id) record.wins++;
    else record.losses++;
    record.maps_won += us;
    record.maps_lost += them;
  }

  // Matches still to play, where both sides are known.
  const upcoming = (
    await db
      .prepare(
        `SELECT m.id, m.event_id, m.round, m.team1_id, m.team2_id, m.stage, m.label, m.sched_at, m.ready_at, e.name AS event_name, e.kind
           FROM matches m JOIN events e ON e.id = m.event_id
          WHERE m.status = 'pending' AND m.is_bye = 0 AND e.status = 'in_progress'
            AND m.team1_id IS NOT NULL AND m.team2_id IS NOT NULL AND (m.team1_id = ?1 OR m.team2_id = ?1)
          ORDER BY COALESCE(m.sched_at, m.ready_at, 0), m.round, m.id LIMIT 10`,
      )
      .bind(team.id)
      .all<{ id: number; event_id: number; round: number; team1_id: number; team2_id: number; stage: string | null; label: string | null; sched_at: number | null; ready_at: number | null; event_name: string; kind: string }>()
  ).results;

  const recentRows = played.slice(0, 10);
  const oppIds = [
    ...recentRows.map((m) => (m.team1_id === team.id ? m.team2_id : m.team1_id)),
    ...upcoming.map((m) => (m.team1_id === team.id ? m.team2_id : m.team1_id)),
  ].filter((x): x is number => x !== null);
  const opps = new Map(
    (
      await db
        .prepare(
          `SELECT t.id, COALESCE(su.username, t.name) AS name, t.tag, t.logo_at FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id
            WHERE t.id IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify([...new Set(oppIds)]))
        .all<{ id: number; name: string; tag: string; logo_at: number | null }>()
    ).results.map((t) => [t.id, t]),
  );
  const stageOf = (m: { label: string | null; kind: string; stage: string | null; round: number }) =>
    m.label ?? (m.kind === "league" && m.stage !== "playoff" ? `Week ${m.round}` : null);

  // Every event the team entered, with where it finished in the ones that are over.
  const entered = (
    await db
      .prepare(
        `SELECT e.id, e.name, e.kind, e.status, e.champion_id, e.team_size, et.registered_at, e.series_season, sr.name AS series_name,
                e.logo_at, e.series_id, (SELECT logo_at FROM series WHERE id = e.series_id) AS series_logo_at
           FROM event_teams et JOIN events e ON e.id = et.event_id LEFT JOIN series sr ON sr.id = e.series_id
          WHERE et.team_id = ? ORDER BY CASE e.status WHEN 'in_progress' THEN 0 WHEN 'registration' THEN 1 ELSE 2 END, et.registered_at DESC`,
      )
      .bind(team.id)
      .all<{ id: number; name: string; kind: string; status: string; champion_id: number | null; team_size: number | null; registered_at: number; series_season: number | null; series_name: string | null; logo_at: number | null; series_id: number | null; series_logo_at: number | null }>()
  ).results;
  const events = [];
  const trophies = [];
  for (const e of entered) {
    let place: number | null = null;
    let finishedAt: number | null = null;
    if (e.status === "completed") {
      const all = (
        await db
          .prepare("SELECT id, event_id, round, team1_id, team2_id, score1, score2, winner_id, is_bye, status, updated_at, stage, bracket, label FROM matches WHERE event_id = ?")
          .bind(e.id)
          .all<MatchRow>()
      ).results;
      finishedAt = all.length ? Math.max(...all.map((m) => m.updated_at)) : null;
      place = placements(e.kind, e.champion_id, all).get(team.id) ?? null;
      if (place) trophies.push({ event_id: e.id, event_name: e.name, kind: e.kind, place, at: finishedAt });
    }
    events.push({ id: e.id, name: e.name, kind: e.kind, logo_at: e.logo_at, series_id: e.series_id, series_logo_at: e.series_logo_at, series_name: e.series_name, series_season: e.series_season, status: e.status, team_size: e.team_size, place, registered_at: e.registered_at, finished_at: finishedAt });
  }
  trophies.sort((a, b) => a.place - b.place || (b.at ?? 0) - (a.at ?? 0));

  const isMember = !!viewer && members.results.some((m) => m.id === viewer.id);
  const owner = members.results.find((m) => m.id === team.owner_id);
  return c.json({
    team: { id: team.id, name: team.name, tag: team.tag, logo_at: team.logo_at, created_at: team.created_at, owner: owner?.username ?? null },
    members: members.results.map((m) => ({
      id: m.id,
      username: m.username,
      ign: m.ign,
      avatar_at: m.avatar_at,
      platform: m.platform ? PLATFORMS[m.platform as keyof typeof PLATFORMS] ?? null : null,
      play_role: m.play_role ? PLAY_ROLES[m.play_role as keyof typeof PLAY_ROLES] ?? null : null,
      banned: isBanned(m.banned_until),
      roster_role: m.roster_role,
      joined_at: m.joined_at,
      is_owner: m.id === team.owner_id,
      is_captain: m.id === team.captain_id,
      is_coach: m.id === team.coach_id,
    })),
    // Each past member once (their latest spell). Only tracked since past teams came in.
    past_members: past.results.filter((h, i, all) => all.findIndex((x) => x.user_id === h.user_id) === i).slice(0, MAX_PAST_MEMBERS),
    record,
    recent_matches: recentRows.map((m) => {
      const first = m.team1_id === team.id;
      const opp = first ? m.team2_id : m.team1_id;
      const [us, them] = first ? [m.score1 ?? 0, m.score2 ?? 0] : [m.score2 ?? 0, m.score1 ?? 0];
      return {
        match_id: m.id, event_id: m.event_id, event_name: m.event_name, stage: stageOf(m),
        opponent: opp ? opps.get(opp) ?? null : null, score: `${us}-${them}`, won: m.winner_id === team.id,
        forfeit: m.forfeit_team_id !== null, at: m.updated_at,
      };
    }),
    upcoming_matches: upcoming.map((m) => {
      const opp = m.team1_id === team.id ? m.team2_id : m.team1_id;
      return { match_id: m.id, event_id: m.event_id, event_name: m.event_name, stage: stageOf(m), opponent: opps.get(opp) ?? null, sched_at: m.sched_at };
    }),
    events,
    trophies,
    viewer: {
      logged_in: !!viewer,
      is_member: isMember,
      is_owner: !!viewer && viewer.id === team.owner_id,
    },
  });
});
