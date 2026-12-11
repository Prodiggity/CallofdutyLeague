import { Hono } from "hono";
import { banLength, isBanned, requireUser } from "./auth";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";
import { siteAlert } from "./sitediscord";

// Scrim Finder (/scrims): a team owner or captain posts a scrim with a time and a mode, and another
// team's owner or captain accepts it. Accepting notifies the poster and takes the scrim off the list.
// Scrims whose time has passed drop off the list on their own.

export const scrims = new Hono<AppEnv>();

export const SCRIM_MODES = {
  hardpoint: "Hardpoint",
  snd: "Search and Destroy",
  hijacked: "Hijacked",
  all: "All 3 (Hardpoint, Search and Destroy, Hijacked)",
} as const;
/** How far ahead a scrim can be posted. */
const MAX_DAYS_AHEAD = 60;

interface ScrimRow {
  id: number;
  team_id: number;
  created_by: number;
  starts_at: number;
  time_zone: string;
  mode: keyof typeof SCRIM_MODES;
  status: string;
}

async function teamsILead(db: D1Database, userId: number) {
  return (
    await db
      .prepare("SELECT id, name, tag FROM teams WHERE (owner_id = ?1 OR captain_id = ?1) AND solo_user_id IS NULL ORDER BY name")
      .bind(userId)
      .all<{ id: number; name: string; tag: string }>()
  ).results;
}

function whenIn(ms: number, timeZone: string) {
  const opts: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" };
  try {
    return new Date(ms).toLocaleString("en-US", { ...opts, timeZone });
  } catch {
    return new Date(ms).toLocaleString("en-US", { ...opts, timeZone: "UTC" });
  }
}

scrims.get("/scrims", async (c) => {
  const db = c.env.DB;
  const viewer = c.get("user");
  const list = (
    await db
      .prepare(
        `SELECT s.id, s.team_id, s.starts_at, s.mode, s.created_at, t.name AS team_name, t.tag AS team_tag, t.logo_at,
                u.username AS posted_by
           FROM scrims s JOIN teams t ON t.id = s.team_id JOIN users u ON u.id = s.created_by
          WHERE s.status = 'open' AND s.starts_at > ?
          ORDER BY s.starts_at`,
      )
      .bind(Date.now())
      .all<{ id: number; team_id: number; starts_at: number; mode: string; created_at: number; team_name: string; team_tag: string; logo_at: number | null; posted_by: string }>()
  ).results;
  const mine = viewer ? await teamsILead(db, viewer.id) : [];
  const mineIds = new Set(mine.map((t) => t.id));
  return c.json({
    modes: SCRIM_MODES,
    logged_in: !!viewer,
    banned: !!viewer && isBanned(viewer.banned_until),
    my_teams: mine,
    scrims: list.map((s) => ({
      ...s,
      can_cancel: mineIds.has(s.team_id),
      accept_teams: mine.filter((t) => t.id !== s.team_id),
    })),
  });
});

scrims.post("/scrims", requireUser, async (c) => {
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, `You're banned ${banLength(user.banned_until!)}, so you can't post or accept scrims.`);
  const body = await readJson(c);
  const teamId = Number(body.teamId);
  const team = (await teamsILead(c.env.DB, user.id)).find((t) => t.id === teamId);
  if (!team) return fail(c, 403, "Only a team's owner or captain can post a scrim for it.");
  const startsAt = Number(body.startsAt);
  if (!Number.isFinite(startsAt) || startsAt <= 0) return fail(c, 400, "Pick a date and time for the scrim.");
  if (startsAt <= Date.now()) return fail(c, 400, "The scrim time has to be in the future.");
  if (startsAt > Date.now() + MAX_DAYS_AHEAD * 86_400_000) return fail(c, 400, `Scrims can be posted up to ${MAX_DAYS_AHEAD} days ahead.`);
  const mode = String(body.mode ?? "");
  if (!(mode in SCRIM_MODES)) return fail(c, 400, "Pick Hardpoint, Search and Destroy, Hijacked or all 3.");
  let timeZone = String(body.timeZone ?? "UTC").slice(0, 64);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    timeZone = "UTC";
  }
  const row = await c.env.DB.prepare(
    "INSERT INTO scrims (team_id, created_by, starts_at, time_zone, mode, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
  )
    .bind(team.id, user.id, Math.round(startsAt), timeZone, mode, Date.now())
    .first<{ id: number }>();
  // Also posted in the site's Discord server (#scrim-finder), if it's set up.
  await siteAlert(c.env.DB, "scrims", row!.id, "new").run();
  return c.json({ ok: true, id: row!.id }, 201);
});

async function loadScrim(c: { env: AppEnv["Bindings"] }, id: number) {
  return c.env.DB.prepare("SELECT id, team_id, created_by, starts_at, time_zone, mode, status FROM scrims WHERE id = ?").bind(id).first<ScrimRow>();
}

scrims.post("/scrims/:id/cancel", requireUser, async (c) => {
  const user = c.get("user")!;
  const scrim = await loadScrim(c, Number(c.req.param("id")));
  if (!scrim || scrim.status !== "open") return fail(c, 404, "That scrim is no longer open.");
  if (!(await teamsILead(c.env.DB, user.id)).some((t) => t.id === scrim.team_id))
    return fail(c, 403, "Only the posting team's owner or captain can cancel this scrim.");
  const r = await c.env.DB.prepare("UPDATE scrims SET status = 'cancelled' WHERE id = ? AND status = 'open'").bind(scrim.id).run();
  if (r.meta.changes) await siteAlert(c.env.DB, "scrims", scrim.id, "cancelled").run();
  return c.json({ ok: true });
});

scrims.post("/scrims/:id/accept", requireUser, async (c) => {
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, `You're banned ${banLength(user.banned_until!)}, so you can't post or accept scrims.`);
  const db = c.env.DB;
  const scrim = await loadScrim(c, Number(c.req.param("id")));
  if (!scrim || scrim.status !== "open" || scrim.starts_at <= Date.now()) return fail(c, 404, "That scrim is no longer open.");
  const body = await readJson(c);
  const team = (await teamsILead(db, user.id)).find((t) => t.id === Number(body.teamId));
  if (!team) return fail(c, 403, "Only a team's owner or captain can accept a scrim for it.");
  if (team.id === scrim.team_id) return fail(c, 400, "Your team posted this scrim, so it can't accept it.");

  const now = Date.now();
  // Only the first team to accept gets it.
  const r = await db
    .prepare("UPDATE scrims SET status = 'accepted', accepted_team_id = ?, accepted_by = ?, accepted_at = ? WHERE id = ? AND status = 'open'")
    .bind(team.id, user.id, now, scrim.id)
    .run();
  if (!r.meta.changes) return fail(c, 409, "Another team just accepted this scrim.");

  const poster = await db.prepare("SELECT name, tag FROM teams WHERE id = ?").bind(scrim.team_id).first<{ name: string; tag: string }>();
  const modeName = scrim.mode === "all" ? "Hardpoint, Search and Destroy and Hijacked" : SCRIM_MODES[scrim.mode];
  const message = `[${team.tag}] ${team.name} (${user.username}) accepted your ${modeName} scrim for ${poster?.name ?? "your team"} on ${whenIn(scrim.starts_at, scrim.time_zone)}.`;
  await db.batch([
    db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)").bind(scrim.created_by, message, `/team?id=${team.id}`, now),
    // The scrim's Discord post is marked taken.
    siteAlert(db, "scrims", scrim.id, "taken"),
  ]);
  return c.json({ ok: true, opponent: poster, starts_at: scrim.starts_at, mode: scrim.mode });
});
