// Skill divisions: one submit of the Create League / Create Tournament form can make several events under
// the same name, one per division, each with the host's own division name. Divisions are only made
// at creation (Richard's choice): after that every division is an ordinary event. The host can still fix a
// division's name in Host tools.

import type { User } from "./types";
import { seenBySql, seesAllEvents } from "./visibility";

export const MIN_DIVISIONS = 2;
export const MAX_DIVISIONS = 10;
const DIVISION_RE = /^[A-Za-z0-9 _.'#&!:()-]{1,30}$/;

export const divisionName = (name: string, division: string) => `${name} - ${division}`;

const MAX_EVENT_NAME = 60;
const cleanDivision = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ");
const tooLong = (full: string) => `"${full}" is too long. The name and division together can be up to ${MAX_EVENT_NAME} characters.`;

function divisionProblem(name: string): string | null {
  if (!name) return "Give every division a name.";
  if (!DIVISION_RE.test(name)) return "Division names are 1 to 30 characters (letters, numbers, spaces and simple punctuation).";
  return null;
}

/** Reads body.divisions. Returns the clean names, null when divisions are off, or an error message. */
export function checkDivisions(value: unknown, eventName: string): string[] | string | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return "Those divisions aren't valid.";
  if (value.length < MIN_DIVISIONS) return `Add at least ${MIN_DIVISIONS} divisions, or switch divisions off.`;
  if (value.length > MAX_DIVISIONS) return `You can create up to ${MAX_DIVISIONS} divisions at once.`;
  const names = value.map(cleanDivision);
  const seen = new Set<string>();
  for (const n of names) {
    const problem = divisionProblem(n);
    if (problem) return problem;
    if (seen.has(n.toLowerCase())) return `Two divisions are called ${n}. Give each one its own name.`;
    seen.add(n.toLowerCase());
    const full = divisionName(eventName, n);
    if (full.length > MAX_EVENT_NAME) return tooLong(full);
  }
  return names;
}

/** The divisions created together with this event, itself included, in the order the host listed them. */
export async function divisionsOf(db: D1Database, user: User | null, event: { id: number; division_set: string | null }) {
  if (!event.division_set) return [];
  const rows = await db
    .prepare(
      // Private divisions only show to people who can see them in lists (and on their own page).
      `SELECT e.id, e.division, e.status FROM events e
        WHERE e.division_set = ?1 AND (e.id = ?2 OR ?3 = 1 OR ${seenBySql("e", "?4")})
        ORDER BY e.id`,
    )
    .bind(event.division_set, event.id, seesAllEvents(user) ? 1 : 0, user?.id ?? -1)
    .all<{ id: number; division: string; status: string }>();
  return rows.results;
}

/**
 * A team plays in one division only (Richard's rule). For each of these teams that is already signed up for,
 * or waiting for approval in, another division created together with this event: that division's name.
 */
export async function otherDivisions(db: D1Database, event: { id: number; division_set: string | null }, teamIds: number[]): Promise<Record<number, string>> {
  if (!event.division_set || !teamIds.length) return {};
  const rows = await db
    .prepare(
      `SELECT x.team_id, e.division FROM events e
         JOIN (SELECT event_id, team_id FROM event_teams UNION SELECT event_id, team_id FROM event_signup_requests) x ON x.event_id = e.id
        WHERE e.division_set = ?1 AND e.id != ?2 AND x.team_id IN (SELECT value FROM json_each(?3))`,
    )
    .bind(event.division_set, event.id, JSON.stringify(teamIds))
    .all<{ team_id: number; division: string }>();
  return Object.fromEntries(rows.results.map((r) => [r.team_id, r.division]));
}

/**
 * Host tools: fix a division's name (typos and such). The event's own name follows, and so does its series
 * when that was named after the division. Returns the new names, or an error message.
 */
export async function renameDivision(
  db: D1Database,
  event: { id: number; name: string; division: string | null; division_set: string | null; series_id: number | null },
  value: unknown,
): Promise<{ division: string; name: string } | string> {
  if (!event.division || !event.division_set) return "This event isn't a division.";
  const division = cleanDivision(value);
  const problem = divisionProblem(division);
  if (problem) return problem;
  const suffix = divisionName("", event.division);
  const swap = (full: string) => (full.endsWith(suffix) ? divisionName(full.slice(0, -suffix.length), division) : full);
  const name = swap(event.name);
  if (name.length > MAX_EVENT_NAME) return tooLong(name);
  // Compared here rather than in SQL so it matches the check at creation.
  const others = await db.prepare("SELECT division FROM events WHERE division_set = ? AND id != ?").bind(event.division_set, event.id).all<{ division: string }>();
  if (others.results.some((o) => o.division.toLowerCase() === division.toLowerCase())) return `There's already a division called ${division}. Give each one its own name.`;
  const updates = [db.prepare("UPDATE events SET division = ?, name = ? WHERE id = ?").bind(division, name, event.id)];
  if (event.series_id) {
    const s = await db.prepare("SELECT id, name FROM series WHERE id = ?").bind(event.series_id).first<{ id: number; name: string }>();
    const seriesName = s ? swap(s.name) : "";
    if (s && seriesName !== s.name) {
      if (seriesName.length > 40) return `"${seriesName}" is too long for this division's series. Series names can be up to 40 characters.`;
      if (await db.prepare("SELECT 1 AS x FROM series WHERE name = ? COLLATE NOCASE AND id != ?").bind(seriesName, s.id).first())
        return `There's already a series called ${seriesName}.`;
      updates.push(db.prepare("UPDATE series SET name = ? WHERE id = ?").bind(seriesName, s.id));
    }
  }
  await db.batch(updates);
  return { division, name };
}
