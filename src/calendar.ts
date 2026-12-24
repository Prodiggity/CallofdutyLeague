import { Hono } from "hono";
import { requireUser } from "./auth";
import { randomToken } from "./crypto";
import { daysTeamCount, matchWhere } from "./events";
import { dayOfMatch, dayStarts, tournamentRounds } from "./tournamentdays";
import type { MatchRow } from "./events";
import { playWindow } from "./schedule";
import { SCRIM_MODES } from "./scrims";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// My Schedule (/my-schedule, in the username menu): one calendar of everything a player is in.
// - League matches with an agreed time, and league matches still waiting for a time (shown across their week).
// - Tournament matches that are ready to play now.
// - Start times of the leagues and tournaments their teams are in (for tournaments, only the ones they
//   were picked for, like profiles), plus tournament check-in windows.
// - Events they host or are an event admin of.
// - Scrims their teams posted or accepted.
// - Casts they're a caster on.
// Players can also turn on a private calendar feed (iCal) to subscribe from Google Calendar, Apple
// Calendar or Outlook: /api/calendar/<token>.ics. Calendar apps can't log in, so the long random token
// in the address is the only key; the player can reset it, or turn the feed off, from the page.

export const calendar = new Hono<AppEnv>();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How far back and ahead the schedule looks. */
const PAST = 120 * DAY;
const AHEAD = 400 * DAY;

export type ItemKind = "match" | "needs_time" | "match_ready" | "event_start" | "checkin" | "hosting" | "scrim" | "cast";

export interface CalendarItem {
  /** Stable id, also used as the calendar feed's UID so edits update the same entry. */
  id: string;
  kind: ItemKind;
  title: string;
  /** ms since epoch. For needs_time: the start of the week the match must be played in. */
  start: number;
  end: number;
  /** Page on the site. */
  link: string;
  /** Second line: event name and where in it (e.g. "Prodiggity League · Week 2"). */
  detail: string;
  /** The player's team for this item, e.g. "[PRO] Prodigy". */
  team: string | null;
  /** Finished matches: the score, from the player's team's side, and whether they won. */
  result?: { score: string; won: boolean } | null;
}

/** Everything on a player's schedule between `from` and `to`, sorted by start time. */
export async function scheduleFor(db: D1Database, userId: number, from: number, to: number): Promise<CalendarItem[]> {
  // Teams they're on, own, captain or coach (and their hidden 1v1 entries).
  const teams = (
    await db
      .prepare(
        `SELECT id, name, tag, solo_user_id FROM teams
          WHERE id IN (SELECT team_id FROM team_members WHERE user_id = ?1)
             OR owner_id = ?1 OR captain_id = ?1 OR coach_id = ?1 OR solo_user_id = ?1`,
      )
      .bind(userId)
      .all<{ id: number; name: string; tag: string; solo_user_id: number | null }>()
  ).results;
  const teamIds = JSON.stringify(teams.map((t) => t.id));
  const teamText = (id: number) => {
    const t = teams.find((x) => x.id === id);
    return !t ? null : t.solo_user_id ? "1v1 entry" : `[${t.tag}] ${t.name}`;
  };

  type EventInfo = {
    id: number; name: string; kind: "league" | "tournament"; status: string; starts_at: number | null; started_at: number | null;
    created_at: number; playoffs_at: number | null; week_starts: string | null; checkin_minutes: number; team_id: number | null; hosting: number;
    playoff_format: string; playoff_reset: number; tournament_days: string | null; max_teams: number;
  };
  const [entriesR, hostedR, scrimsR, castsR] = await Promise.all([
    // Events their teams are in. For tournaments with picked players, only if they were picked (same rule as profiles).
    db
      .prepare(
        `SELECT e.id, e.name, e.kind, e.status, e.starts_at, e.started_at, e.created_at, e.playoffs_at, e.week_starts, e.checkin_minutes, e.playoff_format, e.playoff_reset, e.tournament_days, e.max_teams, et.team_id, 0 AS hosting
           FROM event_teams et JOIN events e ON e.id = et.event_id
          WHERE (et.team_id IN (SELECT value FROM json_each(?1))
                 AND NOT EXISTS (SELECT 1 FROM event_players x WHERE x.event_id = e.id AND x.team_id = et.team_id))
             OR EXISTS (SELECT 1 FROM event_players p WHERE p.event_id = e.id AND p.team_id = et.team_id AND p.user_id = ?2)`,
      )
      .bind(teamIds, userId)
      .all<EventInfo>(),
    // Events they run.
    db
      .prepare(
        `SELECT e.id, e.name, e.kind, e.status, e.starts_at, e.started_at, e.created_at, e.playoffs_at, e.week_starts, e.checkin_minutes, e.playoff_format, e.playoff_reset, e.tournament_days, e.max_teams, NULL AS team_id, 1 AS hosting
           FROM events e
          WHERE e.starts_at IS NOT NULL
            AND (e.organizer_id = ?1 OR EXISTS (SELECT 1 FROM event_admins a WHERE a.event_id = e.id AND a.user_id = ?1))`,
      )
      .bind(userId)
      .all<EventInfo>(),
    // Scrims their teams posted (open or accepted) or accepted.
    db
      .prepare(
        `SELECT s.id, s.team_id, s.accepted_team_id, s.starts_at, s.mode, s.status,
                t.name AS team_name, t.tag AS team_tag, a.name AS acc_name, a.tag AS acc_tag
           FROM scrims s JOIN teams t ON t.id = s.team_id LEFT JOIN teams a ON a.id = s.accepted_team_id
          WHERE s.status IN ('open', 'accepted') AND s.starts_at BETWEEN ?2 AND ?3
            AND (s.team_id IN (SELECT value FROM json_each(?1)) OR s.accepted_team_id IN (SELECT value FROM json_each(?1)))`,
      )
      .bind(teamIds, from, to)
      .all<{ id: number; team_id: number; accepted_team_id: number | null; starts_at: number; mode: keyof typeof SCRIM_MODES; status: string;
        team_name: string; team_tag: string; acc_name: string | null; acc_tag: string | null }>(),
    // Casts they're on. A match cast uses the match's agreed time when there is one.
    db
      .prepare(
        `SELECT c.id, c.event_id, c.match_id, c.title, COALESCE(m.sched_at, c.starts_at) AS at, e.name AS event_name, e.kind,
                m.stage, m.label, m.week, m.round, m.status AS match_status,
                COALESCE(s1.username, t1.name) AS team1, COALESCE(s2.username, t2.name) AS team2
           FROM cast_casters cc JOIN casts c ON c.id = cc.cast_id JOIN events e ON e.id = c.event_id
           LEFT JOIN matches m ON m.id = c.match_id
           LEFT JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN users s1 ON s1.id = t1.solo_user_id
           LEFT JOIN teams t2 ON t2.id = m.team2_id LEFT JOIN users s2 ON s2.id = t2.solo_user_id
          WHERE cc.user_id = ?1 AND COALESCE(m.sched_at, c.starts_at) BETWEEN ?2 AND ?3`,
      )
      .bind(userId, from, to)
      .all<{ id: number; event_id: number; match_id: number | null; title: string | null; at: number; event_name: string; kind: string;
        stage: MatchRow["stage"]; label: string | null; week: number | null; round: number; match_status: string | null; team1: string | null; team2: string | null }>(),
  ]);

  const items: CalendarItem[] = [];
  const entries = entriesR.results;
  const startedIn = new Set<number>();

  // Tournaments over several days: each bracket round's day, and when each day starts.
  const multiDay = [...new Map([...entries, ...hostedR.results].filter((e) => e.kind === "tournament" && e.tournament_days).map((e) => [e.id, e])).values()];
  const counts = multiDay.length
    ? new Map((await db.prepare("SELECT event_id, COUNT(*) AS n FROM event_teams WHERE event_id IN (SELECT value FROM json_each(?)) GROUP BY event_id")
        .bind(JSON.stringify(multiDay.map((e) => e.id))).all<{ event_id: number; n: number }>()).results.map((r) => [r.event_id, r.n]))
    : new Map<number, number>();
  const plans = new Map(multiDay.map((e) => {
    const rounds = tournamentRounds(e, daysTeamCount(e, counts.get(e.id) ?? 0));
    return [e.id, { rounds, starts: dayStarts(e, Math.max(1, ...rounds.map((r) => r.day))) }];
  }));

  // Event starts and tournament check-in.
  for (const e of [...entries, ...hostedR.results]) {
    if (e.starts_at === null) continue;
    if (startedIn.has(e.id)) continue; // a host playing in their own event gets one entry
    startedIn.add(e.id);
    const what = e.kind === "league" ? "League" : "Tournament";
    const team = e.team_id !== null ? teamText(e.team_id) : null;
    items.push({
      id: `event-${e.id}`,
      kind: e.hosting ? "hosting" : "event_start",
      title: e.hosting ? `${what} starts (you're running it): ${e.name}` : `${what} starts: ${e.name}`,
      start: e.starts_at,
      end: e.starts_at + (e.kind === "tournament" ? 4 * HOUR : HOUR),
      link: `/event?id=${e.id}`,
      detail: e.status === "registration" ? `${e.name} · sign-ups open` : e.name,
      team,
    });
    // Day 2 onwards of a tournament over several days.
    const plan = plans.get(e.id);
    if (plan)
      plan.starts.forEach((start, i) => {
        if (i === 0 || start === null) return;
        const rounds = plan.rounds.filter((r) => r.day === i + 1).map((r) => r.label).join(", ");
        items.push({
          id: `event-${e.id}-day${i + 1}`,
          kind: e.hosting ? "hosting" : "event_start",
          title: `Tournament Day ${i + 1}${e.hosting ? " (you're running it)" : ""}: ${e.name}`,
          start,
          end: start + 4 * HOUR,
          link: `/event?id=${e.id}`,
          detail: `${e.name} · Day ${i + 1}${rounds ? `: ${rounds}` : ""}`,
          team,
        });
      });
    if (e.kind === "tournament" && e.checkin_minutes > 0 && !e.hosting) {
      items.push({
        id: `checkin-${e.id}`,
        kind: "checkin",
        title: `Check in: ${e.name}`,
        start: e.starts_at - e.checkin_minutes * MINUTE,
        end: e.starts_at,
        link: `/event?id=${e.id}`,
        detail: `${e.name} · check-in opens ${e.checkin_minutes} minutes before the start`,
        team,
      });
    }
  }

  // Their matches in those events.
  if (entries.length) {
    const pairs = entries.map((e) => [e.id, e.team_id]);
    const byEvent = new Map(entries.map((e) => [e.id, e]));
    const matches = (
      await db
        .prepare(
          `SELECT m.id, m.event_id, m.round, m.week, m.stage, m.label, m.pkey, m.ready_at, m.sched_at, m.status, m.score1, m.score2, m.winner_id,
                  m.team1_id, m.team2_id, m.forfeit_team_id, json_extract(j.value, '$[1]') AS my_team,
                  COALESCE(s1.username, t1.name) AS team1, COALESCE(s2.username, t2.name) AS team2
             FROM json_each(?1) j
             JOIN matches m ON m.event_id = json_extract(j.value, '$[0]') AND json_extract(j.value, '$[1]') IN (m.team1_id, m.team2_id)
             LEFT JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN users s1 ON s1.id = t1.solo_user_id
             LEFT JOIN teams t2 ON t2.id = m.team2_id LEFT JOIN users s2 ON s2.id = t2.solo_user_id
            WHERE m.is_bye = 0`,
        )
        .bind(JSON.stringify(pairs))
        .all<{ id: number; event_id: number; round: number; week: number | null; stage: MatchRow["stage"]; label: string | null; pkey: string | null; ready_at: number | null;
          sched_at: number | null; status: string; score1: number | null; score2: number | null; winner_id: number | null; team1_id: number | null; team2_id: number | null;
          forfeit_team_id: number | null; my_team: number; team1: string | null; team2: string | null }>()
    ).results;
    for (const m of matches) {
      const e = byEvent.get(m.event_id)!;
      const mineFirst = m.team1_id === m.my_team;
      const opp = (mineFirst ? m.team2 : m.team1) ?? "TBD";
      const where = matchWhere(e.kind, m);
      const base = { link: `/match?id=${m.id}`, detail: `${e.name} · ${where}`, team: teamText(m.my_team) };
      const done = m.status === "completed";
      const result = done && m.score1 !== null && m.score2 !== null
        ? { score: mineFirst ? `${m.score1}-${m.score2}` : `${m.score2}-${m.score1}`, won: m.winner_id === m.my_team }
        : null;
      if (m.sched_at !== null) {
        items.push({ ...base, id: `match-${m.id}`, kind: "match", title: `vs ${opp}`, start: m.sched_at, end: m.sched_at + 2 * HOUR, result });
        continue;
      }
      if (done || e.status !== "in_progress" || m.team1_id === null || m.team2_id === null) continue;
      if (e.kind === "league") {
        const w = playWindow(e, { stage: m.stage, week: m.week, round: m.round, ready_at: m.ready_at });
        if (w) items.push({ ...base, id: `match-${m.id}`, kind: "needs_time", title: `vs ${opp} (agree a time)`, start: w.start, end: w.end });
      } else if (m.ready_at === null && plans.has(e.id)) {
        // Tournaments over several days: a match waiting for its day.
        const plan = plans.get(e.id)!;
        const day = dayOfMatch(plan.rounds, m);
        const start = day ? plan.starts[day - 1] : null;
        if (day && start) items.push({ ...base, id: `match-${m.id}`, kind: "match", title: `vs ${opp} (Day ${day})`, start, end: start + HOUR });
      } else if (m.ready_at === null && e.starts_at !== null && e.starts_at > Date.now()) {
        // Started before its start time: the match waits for it.
        items.push({ ...base, id: `match-${m.id}`, kind: "match", title: `vs ${opp}`, start: e.starts_at, end: e.starts_at + HOUR });
      } else if (m.ready_at !== null) {
        items.push({ ...base, id: `match-${m.id}`, kind: "match_ready", title: `vs ${opp} (ready to play)`, start: m.ready_at, end: m.ready_at + HOUR });
      }
    }
  }

  for (const s of scrimsR.results) {
    const ours = teams.some((t) => t.id === s.team_id);
    const myTeam = ours ? s.team_id : s.accepted_team_id!;
    const mode = s.mode === "all" ? "All 3 modes" : SCRIM_MODES[s.mode] ?? s.mode;
    const title = s.status === "open"
      ? "Scrim posted (waiting for a team)"
      : `Scrim vs ${ours ? `[${s.acc_tag}] ${s.acc_name}` : `[${s.team_tag}] ${s.team_name}`}`;
    items.push({ id: `scrim-${s.id}`, kind: "scrim", title, start: s.starts_at, end: s.starts_at + 2 * HOUR, link: "/scrims", detail: `Scrim · ${mode}`, team: teamText(myTeam) });
  }

  for (const c of castsR.results) {
    const isMatch = c.match_id !== null;
    items.push({
      id: `cast-${c.id}`,
      kind: "cast",
      title: isMatch ? `Casting: ${c.team1 ?? "TBD"} vs ${c.team2 ?? "TBD"}` : `Casting: ${c.title ?? c.event_name}`,
      start: c.at,
      end: c.at + (isMatch ? 2 * HOUR : 4 * HOUR),
      link: isMatch ? `/match?id=${c.match_id}` : `/event?id=${c.event_id}#watch`,
      detail: isMatch ? `${c.event_name} · ${matchWhere(c.kind, { stage: c.stage, label: c.label, week: c.week, round: c.round })}` : c.event_name,
      team: null,
    });
  }

  return items.filter((i) => i.end >= from && i.start <= to).sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
}

/** The site's address for links in the feed. */
function siteOrigin(env: AppEnv["Bindings"], url: string) {
  return (env.SITE_URL || new URL(url).origin).replace(/\/+$/, "");
}

function feedUrl(origin: string, token: string) {
  return `${origin}/api/calendar/${token}.ics`;
}

// ---- The page ----

calendar.get("/my-schedule", requireUser, async (c) => {
  const user = c.get("user")!;
  const now = Date.now();
  const [items, row] = await Promise.all([
    scheduleFor(c.env.DB, user.id, now - PAST, now + AHEAD),
    c.env.DB.prepare("SELECT calendar_token FROM users WHERE id = ?").bind(user.id).first<{ calendar_token: string | null }>(),
  ]);
  const token = row?.calendar_token ?? null;
  return c.json({ now, items, feed: token ? { url: feedUrl(siteOrigin(c.env, c.req.url), token) } : null });
});

/** Turn the calendar feed on (keeps the current address), make a new address (old subscriptions stop), or turn it off. */
calendar.post("/my-schedule/feed", requireUser, async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const action = String(body.action ?? "");
  if (!["on", "reset", "off"].includes(action)) return fail(c, 400, "Unknown action.");
  const db = c.env.DB;
  if (action === "off") {
    await db.prepare("UPDATE users SET calendar_token = NULL WHERE id = ?").bind(user.id).run();
    return c.json({ feed: null });
  }
  let token = (await db.prepare("SELECT calendar_token FROM users WHERE id = ?").bind(user.id).first<{ calendar_token: string | null }>())?.calendar_token ?? null;
  if (!token || action === "reset") {
    token = randomToken(24);
    await db.prepare("UPDATE users SET calendar_token = ? WHERE id = ?").bind(token, user.id).run();
  }
  return c.json({ feed: { url: feedUrl(siteOrigin(c.env, c.req.url), token) } });
});

// ---- The calendar feed (iCal) ----

/** Escapes text for an iCal property value. */
function icsText(s: string) {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** iCal lines are at most 75 bytes; longer ones continue on the next line after a space. */
function fold(line: string) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = "";
  for (const ch of line) {
    if (enc.encode(cur + ch).length > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
    }
    cur += ch;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const icsTime = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export function buildIcs(items: CalendarItem[], origin: string, now = Date.now()) {
  const host = new URL(origin).host;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Crowned Arena//My Schedule//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:Crowned Arena",
    "X-WR-CALDESC:Your matches\\, events\\, scrims and casts",
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];
  for (const i of items) {
    // Matches still waiting for a time span a whole week, which would only clutter a calendar app.
    if (i.kind === "needs_time") continue;
    const url = origin + i.link;
    const desc = [i.detail, i.team ? `Team: ${i.team}` : null, i.result ? `Result: ${i.result.score} ${i.result.won ? "win" : "loss"}` : null, url]
      .filter(Boolean).join("\n");
    lines.push(
      "BEGIN:VEVENT",
      `UID:${i.id}@${host}`,
      `DTSTAMP:${icsTime(now)}`,
      `DTSTART:${icsTime(i.start)}`,
      `DTEND:${icsTime(i.end)}`,
      `SUMMARY:${icsText(i.title)}`,
      `DESCRIPTION:${icsText(desc)}`,
      `URL:${url}`,
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

calendar.get("/calendar/:file", async (c) => {
  const m = c.req.param("file").match(/^([A-Za-z0-9_-]{20,64})\.ics$/);
  if (!m) return c.text("Not found.", 404);
  const user = await c.env.DB.prepare("SELECT id FROM users WHERE calendar_token = ?").bind(m[1]).first<{ id: number }>();
  if (!user) return c.text("This calendar address was reset or turned off. Get the new one from My Schedule on the site.", 404);
  const now = Date.now();
  const origin = siteOrigin(c.env, c.req.url);
  const items = await scheduleFor(c.env.DB, user.id, now - 60 * DAY, now + AHEAD);
  return c.body(buildIcs(items, origin, now), 200, {
    "Content-Type": "text/calendar; charset=utf-8",
    "Content-Disposition": 'inline; filename="crowned-arena.ics"',
    "Cache-Control": "private, max-age=900",
    // The address is the key: don't let it leak through the Referer header or search engines.
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex",
  });
});
