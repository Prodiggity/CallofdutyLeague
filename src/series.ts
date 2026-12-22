import { can } from "./perms";
import { Hono } from "hono";
import type { Context } from "hono";
import { bannedMessage, isBanned, requireUser, verificationProblem } from "./auth";
import { teamAlert } from "./discord";
import { divisionName } from "./divisions";
import { minorsOf } from "./events";
import type { AppEnv, User } from "./types";
import { fail, readJson } from "./util";

// Series: a host's recurring league or tournament, e.g. "Prodiggity League". Each season of a
// series is its own event (Season 1, Season 2, ...). Starting a new season copies the last season's
// settings into a new event with an empty sign-up list, so every team signs up again, and seeds,
// groups, standings and team stats start fresh (they belong to each season's event). Past seasons
// stay on the series page as history.
//
// (The old site-wide seasons on the Admin page were removed: series seasons are the only seasons.)

export const series = new Hono<AppEnv>();

type Kind = "league" | "tournament";

const SERIES_NAME_RE = /^[A-Za-z0-9 _.'#&!:()-]{3,40}$/;
const EVENT_NAME_RE = /^[A-Za-z0-9 _.'#&!:()-]{3,60}$/;

export interface SeriesRow {
  id: number;
  kind: Kind;
  name: string;
  host_id: number;
  created_at: number;
}

function canHost(user: User, kind: Kind) {
  return user.is_admin || (kind === "league" ? user.can_host_leagues : user.can_host_tournaments);
}

/** The series host or a site admin. */
function canManageSeries(user: User | null, s: SeriesRow) {
  return !!user && (s.host_id === user.id || can(user, "events"));
}

function idParam(c: Context<AppEnv>, name: string): number | null {
  const n = Number(c.req.param(name));
  return Number.isInteger(n) && n > 0 ? n : null;
}

function cleanName(v: unknown) {
  return String(v ?? "").trim().replace(/\s+/g, " ");
}

/** The season of this series that is open for sign-ups, if any (only one at a time). */
async function openSeason(db: D1Database, seriesId: number) {
  return db
    .prepare("SELECT id, series_season FROM events WHERE series_id = ? AND status = 'registration' LIMIT 1")
    .bind(seriesId)
    .first<{ id: number; series_season: number }>();
}

async function nextSeasonNo(db: D1Database, seriesId: number) {
  const r = await db.prepare("SELECT COALESCE(MAX(series_season), 0) + 1 AS n FROM events WHERE series_id = ?").bind(seriesId).first<{ n: number }>();
  return r?.n ?? 1;
}

/**
 * For the Create League / Create Tournament form: which series (if any) the new event joins, and as
 * which season. body.series_id picks one of the host's series; body.new_series names a new one
 * (created here, as Season 1). Returns null for a stand-alone event, or an error message.
 */
export async function seriesForNewEvent(
  db: D1Database,
  user: User,
  kind: Kind,
  body: Record<string, unknown>,
): Promise<{ id: number; season: number } | string | null> {
  const newName = cleanName(body.new_series);
  if (newName) {
    if (!SERIES_NAME_RE.test(newName)) return "Series names are 3 to 40 characters (letters, numbers, spaces and simple punctuation).";
    if (await db.prepare("SELECT 1 AS x FROM series WHERE name = ? COLLATE NOCASE").bind(newName).first())
      return "There's already a series with that name.";
    const row = await db
      .prepare("INSERT INTO series (kind, name, host_id, created_at) VALUES (?, ?, ?, ?) RETURNING id")
      .bind(kind, newName, user.id, Date.now())
      .first<{ id: number }>();
    return { id: row!.id, season: 1 };
  }
  if (body.series_id === undefined || body.series_id === null || body.series_id === "") return null;
  const s = await db.prepare("SELECT * FROM series WHERE id = ?").bind(Number(body.series_id)).first<SeriesRow>();
  if (!s) return "That series doesn't exist any more.";
  if (!canManageSeries(user, s)) return "You can only add seasons to your own series.";
  if (s.kind !== kind) return `${s.name} is a ${s.kind} series.`;
  const open = await openSeason(db, s.id);
  if (open) return `Season ${open.series_season} of ${s.name} is still open for sign-ups. Start it (or delete it) before adding the next season.`;
  return { id: s.id, season: await nextSeasonNo(db, s.id) };
}

/**
 * Same, for an event made with skill divisions: a new series becomes one series per division
 * ("Winter League - Gold"), in the order of `divisions`, each starting at Season 1.
 */
export async function seriesForDivisions(
  db: D1Database,
  user: User,
  kind: Kind,
  body: Record<string, unknown>,
  divisions: string[],
): Promise<{ id: number; season: number }[] | string | null> {
  if (body.series_id !== undefined && body.series_id !== null && body.series_id !== "")
    return "Divisions can't be added to a series that already exists. Pick a new series or no series, or switch divisions off.";
  const base = cleanName(body.new_series);
  if (!base) return null;
  const names = divisions.map((d) => divisionName(base, d));
  for (const n of names) {
    if (!SERIES_NAME_RE.test(n)) return `Each division gets its own series, and "${n}" doesn't work as a series name: 3 to 40 characters (letters, numbers, spaces and simple punctuation).`;
    if (await db.prepare("SELECT 1 AS x FROM series WHERE name = ? COLLATE NOCASE").bind(n).first())
      return `There's already a series called ${n}.`;
  }
  const now = Date.now();
  const rows = await db.batch<{ id: number }>(
    names.map((n) => db.prepare("INSERT INTO series (kind, name, host_id, created_at) VALUES (?, ?, ?, ?) RETURNING id").bind(kind, n, user.id, now)),
  );
  return rows.map((r) => ({ id: r.results[0].id, season: 1 }));
}

/** Owners and captains of the teams that played a season: they hear when the next one opens. */
async function tellLastSeasonsTeams(db: D1Database, prevEventId: number, newEventId: number, label: string) {
  const link = `/event?id=${newEventId}`;
  const message = `Sign-ups for ${label} are open. Teams from last season need to sign up again to play.`;
  const teams = await db.prepare("SELECT team_id FROM event_teams WHERE event_id = ?").bind(prevEventId).all<{ team_id: number }>();
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT u, ?1, ?2, ?3, ?4 FROM (
           SELECT t.owner_id AS u FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?5
           UNION SELECT t.captain_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?5
         ) WHERE u IS NOT NULL`,
      )
      .bind(newEventId, message, link, now, prevEventId),
    ...teams.results.map((t) => teamAlert(db, "signups_seasons", t.team_id, newEventId, message, link)),
  ]);
}

// ---- List series (anyone) ----
series.get("/series", async (c) => {
  const user = c.get("user");
  const kind = c.req.query("kind");
  const rows = await c.env.DB.prepare(
    `SELECT s.id, s.kind, s.name, s.host_id, s.logo_at, u.username AS host, u.is_partner AS partner, s.created_at,
            (SELECT COUNT(*) FROM events e WHERE e.series_id = s.id AND e.visibility = 'public') AS season_count,
            le.id AS latest_event_id, le.series_season AS latest_season, le.status AS latest_status,
            le.starts_at AS latest_starts_at, le.logo_at AS latest_logo_at,
            (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = le.id) AS latest_team_count, le.max_teams AS latest_max_teams
       FROM series s
       JOIN users u ON u.id = s.host_id
       LEFT JOIN events le ON le.id = (SELECT id FROM events WHERE series_id = s.id AND visibility = 'public' ORDER BY series_season DESC LIMIT 1)
      WHERE ?1 IS NULL OR s.kind = ?1
      ORDER BY u.is_partner DESC, -- partnered hosts' series first
               CASE le.status WHEN 'registration' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, s.name COLLATE NOCASE
      LIMIT 200`,
  )
    .bind(kind === "league" || kind === "tournament" ? kind : null)
    .all<{ host_id: number; partner: number }>();
  const list = rows.results.map((r) => ({ ...r, partner: !!r.partner }));
  return c.json({ series: list, my_series: user ? list.filter((r) => r.host_id === user.id || can(user, "events")) : [] });
});

// ---- One series and all its seasons (anyone) ----
series.get("/series/:id", async (c) => {
  const user = c.get("user");
  const db = c.env.DB;
  const s = await db.prepare("SELECT * FROM series WHERE id = ?").bind(idParam(c, "id")).first<SeriesRow>();
  if (!s) return fail(c, 404, "Series not found.");
  const [host, seasons, entries] = await Promise.all([
    db.prepare("SELECT username, is_partner FROM users WHERE id = ?").bind(s.host_id).first<{ username: string; is_partner: number }>(),
    db
      .prepare(
        `SELECT e.id, e.name, e.series_season AS season, e.status, e.logo_at, e.starts_at, e.started_at, e.created_at, e.max_teams,
                e.best_of, e.groups, e.weeks, e.matches_per_week, e.scoring, e.minor_bonus, e.round_robins, e.signup_approval, e.casters_allowed, e.adults_only, e.playoff_format, e.team_size, e.game_mode, e.checkin_minutes, e.visibility, e.public_at,
                (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = e.id) AS team_count,
                e.champion_id, COALESCE(cu.username, ct.name) AS champion_name, ct.tag AS champion_tag, ct.logo_at AS champion_logo_at,
                ct.solo_user_id AS champion_solo_id
           FROM events e
           LEFT JOIN teams ct ON ct.id = e.champion_id
           LEFT JOIN users cu ON cu.id = ct.solo_user_id
          WHERE e.series_id = ?1 AND (?2 = 1 OR e.visibility = 'public')
          ORDER BY e.series_season DESC`,
      )
      .bind(s.id, canManageSeries(user, s) ? 1 : 0)
      .all<{ id: number; season: number; status: string; team_count: number }>(),
    db
      .prepare("SELECT et.event_id, et.team_id FROM event_teams et JOIN events e ON e.id = et.event_id WHERE e.series_id = ?")
      .bind(s.id)
      .all<{ event_id: number; team_id: number }>(),
  ]);
  // How many of each season's teams also played the season before it.
  const bySeason = new Map<number, Set<number>>();
  for (const e of seasons.results) bySeason.set(e.id, new Set());
  for (const r of entries.results) bySeason.get(r.event_id)?.add(r.team_id);
  const list = seasons.results.map((e, i) => {
    const prev = seasons.results[i + 1];
    const prevTeams = prev ? bySeason.get(prev.id)! : null;
    const returning = prevTeams ? [...bySeason.get(e.id)!].filter((t) => prevTeams.has(t)).length : null;
    return { ...e, returning_teams: returning };
  });
  const manage = canManageSeries(user, s);
  // Minor tournaments inside each league season.
  const minors = s.kind === "league" ? await minorsOf(db, list.map((e) => e.id)) : [];
  const open = list.find((e) => e.status === "registration");
  return c.json({
    series: { ...s, host: host?.username ?? "unknown", partner: !!host?.is_partner },
    seasons: list,
    minors,
    next_season: (list[0]?.season ?? 0) + 1,
    viewer: {
      can_manage: manage,
      // Starting the next season: not while another season is still open for sign-ups.
      can_start_season: manage && !open && list.length > 0,
      blocked_reason: manage && open ? `Season ${open.season} is still open for sign-ups. Start it (or delete it) before adding the next season.` : null,
      can_delete: manage && list.length === 0,
    },
  });
});

// ---- Create a series without a season yet (the Create form can also make one) ----
series.post("/series", requireUser, async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const kind = String(body.kind ?? "");
  if (kind !== "league" && kind !== "tournament") return fail(c, 400, "Choose league or tournament.");
  if (!canHost(user, kind)) return fail(c, 403, `Only admins and players approved to host ${kind}s can start a series.`);
  if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
  const name = cleanName(body.name);
  if (!SERIES_NAME_RE.test(name)) return fail(c, 400, "Series names are 3 to 40 characters (letters, numbers, spaces and simple punctuation).");
  if (await c.env.DB.prepare("SELECT 1 AS x FROM series WHERE name = ? COLLATE NOCASE").bind(name).first())
    return fail(c, 400, "There's already a series with that name.");
  const row = await c.env.DB.prepare("INSERT INTO series (kind, name, host_id, created_at) VALUES (?, ?, ?, ?) RETURNING id")
    .bind(kind, name, user.id, Date.now())
    .first<{ id: number }>();
  return c.json({ series: { id: row!.id } }, 201);
});

// ---- Rename (host or site admin) ----
series.put("/series/:id", requireUser, async (c) => {
  const user = c.get("user")!;
  const db = c.env.DB;
  const s = await db.prepare("SELECT * FROM series WHERE id = ?").bind(idParam(c, "id")).first<SeriesRow>();
  if (!s) return fail(c, 404, "Series not found.");
  if (!canManageSeries(user, s)) return fail(c, 403, "Only the series host can rename it.");
  const name = cleanName((await readJson(c)).name);
  if (!SERIES_NAME_RE.test(name)) return fail(c, 400, "Series names are 3 to 40 characters (letters, numbers, spaces and simple punctuation).");
  if (await db.prepare("SELECT 1 AS x FROM series WHERE name = ? COLLATE NOCASE AND id != ?").bind(name, s.id).first())
    return fail(c, 400, "There's already a series with that name.");
  await db.prepare("UPDATE series SET name = ? WHERE id = ?").bind(name, s.id).run();
  return c.json({ ok: true });
});

// ---- Delete an empty series (host or site admin) ----
series.delete("/series/:id", requireUser, async (c) => {
  const user = c.get("user")!;
  const db = c.env.DB;
  const s = await db.prepare("SELECT * FROM series WHERE id = ?").bind(idParam(c, "id")).first<SeriesRow>();
  if (!s) return fail(c, 404, "Series not found.");
  if (!canManageSeries(user, s)) return fail(c, 403, "Only the series host can delete it.");
  if (await db.prepare("SELECT 1 AS x FROM events WHERE series_id = ?").bind(s.id).first())
    return fail(c, 409, "This series has seasons, so it can't be deleted. Its history stays on the site.");
  await db.batch([
    db.prepare("DELETE FROM images WHERE kind = 'series' AND ref_id = ?").bind(s.id),
    db.prepare("DELETE FROM series WHERE id = ?").bind(s.id),
  ]);
  return c.json({ ok: true });
});

// ---- Start the next season (host or site admin) ----
// Copies the latest season's settings (format, best of, groups, weeks, playoffs, check-in, Discord
// channel, event admins) into a new event that is open for sign-ups with no teams in it.
series.post("/series/:id/seasons", requireUser, async (c) => {
  const user = c.get("user")!;
  const db = c.env.DB;
  const s = await db.prepare("SELECT * FROM series WHERE id = ?").bind(idParam(c, "id")).first<SeriesRow>();
  if (!s) return fail(c, 404, "Series not found.");
  if (!canManageSeries(user, s)) return fail(c, 403, "Only the series host can start a new season.");
  if (!canHost(user, s.kind)) return fail(c, 403, `Your ${s.kind} hosting rights have been switched off, so you can't start a new season.`);
  if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
  const unverified = verificationProblem(c.env, user);
  if (unverified) return fail(c, 403, unverified);
  const open = await openSeason(db, s.id);
  if (open) return fail(c, 409, `Season ${open.series_season} is still open for sign-ups. Start it (or delete it) before adding the next season.`);
  const prev = await db
    .prepare("SELECT * FROM events WHERE series_id = ? ORDER BY series_season DESC LIMIT 1")
    .bind(s.id)
    .first<Record<string, unknown> & { id: number; series_season: number; checkin_minutes: number; max_teams: number; kind: Kind; groups: number; playoff_format: string; playoff_wb_per_group: number; playoff_lb_per_group: number }>();
  if (!prev) return fail(c, 409, `This series has no seasons yet. Create Season 1 from the Create ${s.kind === "league" ? "League" : "Tournament"} tab and pick this series.`);

  const body = await readJson(c);
  const season = prev.series_season + 1;
  const name = cleanName(body.name) || `${s.name} Season ${season}`;
  if (!EVENT_NAME_RE.test(name)) return fail(c, 400, "Name must be 3 to 60 characters (letters, numbers, spaces and simple punctuation).");
  let startsAt: number | null = null;
  if (body.starts_at !== undefined && body.starts_at !== null && body.starts_at !== "") {
    startsAt = Number(body.starts_at);
    if (!Number.isFinite(startsAt) || startsAt <= 0) return fail(c, 400, "That start date isn't valid.");
  }
  if (prev.checkin_minutes && !startsAt) return fail(c, 400, "This series uses check-in, so the new season needs a start time.");
  let maxTeams = prev.max_teams;
  if (body.max_teams !== undefined && body.max_teams !== null && body.max_teams !== "") {
    maxTeams = Number(body.max_teams);
    if (!Number.isSafeInteger(maxTeams) || maxTeams < 2) return fail(c, 400, "Enter how many teams can join (at least 2).");
    if (prev.kind === "league") {
      if (prev.groups * 2 > maxTeams) return fail(c, 400, `${prev.groups} groups need at least ${prev.groups * 2} teams (2 per group).`);
      const spots = prev.playoff_format === "none" ? 0 : prev.groups * (prev.playoff_wb_per_group + (prev.playoff_format === "double" ? prev.playoff_lb_per_group : 0));
      if (spots > maxTeams) return fail(c, 400, `The playoffs take ${spots} teams, so allow at least that many.`);
    }
  }

  const row = await db
    .prepare(
      `INSERT INTO events (kind, name, game, description, max_teams, best_of, starts_at, organizer_id, created_at,
                           groups, weeks, matches_per_week, playoff_format, playoff_wb_per_group, playoff_lb_per_group, playoff_reset, final_best_of,
                           team_size, game_mode, checkin_minutes, discord_webhook, discord_routes, series_id, series_season, scoring, minor_bonus, round_robins, signup_approval, casters_allowed, adults_only, playoff_weeks, tournament_days, visibility, discord_invite, group_mode)
       SELECT kind, ?, game, description, ?, best_of, ?, ?, ?,
              groups, weeks, matches_per_week, playoff_format, playoff_wb_per_group, playoff_lb_per_group, playoff_reset, final_best_of,
              team_size, game_mode, checkin_minutes, discord_webhook, discord_routes, series_id, ?, scoring, minor_bonus, round_robins, signup_approval, casters_allowed, adults_only, playoff_weeks,
              json_remove(tournament_days, '$.starts'), visibility, discord_invite, group_mode
         FROM events WHERE id = ?
       RETURNING id`,
    )
    .bind(name, maxTeams, startsAt, user.id, Date.now(), season, prev.id)
    .first<{ id: number }>();
  const id = row!.id;
  // The same event admins help run the new season.
  await db
    .prepare("INSERT INTO event_admins (event_id, user_id, added_by, added_at) SELECT ?, user_id, ?, ? FROM event_admins WHERE event_id = ?")
    .bind(id, user.id, Date.now(), prev.id)
    .run();
  // Last season's own logo carries over (the host can change it in Host tools).
  await db.batch([
    db
      .prepare("INSERT INTO images (kind, ref_id, content_type, data, updated_at) SELECT 'event', ?, content_type, data, ? FROM images WHERE kind = 'event' AND ref_id = ?")
      .bind(id, Date.now(), prev.id),
    db.prepare("UPDATE events SET logo_at = (SELECT updated_at FROM images WHERE kind = 'event' AND ref_id = ?1) WHERE id = ?1").bind(id),
  ]);
  await tellLastSeasonsTeams(db, prev.id, id, name);
  return c.json({ event: { id, season } }, 201);
});

/** For an event page: its series and the other seasons, for the season switcher. */
export async function seriesInfo(db: D1Database, event: { id: number; series_id: number | null; series_season: number | null }) {
  if (!event.series_id) return null;
  const s = await db.prepare("SELECT id, name, host_id, logo_at FROM series WHERE id = ?").bind(event.series_id).first<{ id: number; name: string; logo_at: number | null }>();
  if (!s) return null;
  const seasons = await db
    // Private seasons stay out of the season switcher (except the one being viewed).
    .prepare("SELECT id AS event_id, series_season AS season, status FROM events WHERE series_id = ? AND (visibility = 'public' OR id = ?) ORDER BY series_season DESC")
    .bind(s.id, event.id)
    .all<{ event_id: number; season: number; status: string }>();
  return { id: s.id, name: s.name, logo_at: s.logo_at, season: event.series_season, seasons: seasons.results };
}
