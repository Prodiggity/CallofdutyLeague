// Skill divisions: one submit of the Create League / Create Tournament form can make several events under
// the same name, one per division, each with the host's own division name. This is a creation tool only
// (Richard's choice): after that every division is an ordinary event, and divisions can't be added or renamed.

import type { User } from "./types";
import { seenBySql, seesAllEvents } from "./visibility";

export const MIN_DIVISIONS = 2;
export const MAX_DIVISIONS = 10;
const DIVISION_RE = /^[A-Za-z0-9 _.'#&!:()-]{1,30}$/;

export const divisionName = (name: string, division: string) => `${name} - ${division}`;

/** Reads body.divisions. Returns the clean names, null when divisions are off, or an error message. */
export function checkDivisions(value: unknown, eventName: string): string[] | string | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return "Those divisions aren't valid.";
  if (value.length < MIN_DIVISIONS) return `Add at least ${MIN_DIVISIONS} divisions, or switch divisions off.`;
  if (value.length > MAX_DIVISIONS) return `You can create up to ${MAX_DIVISIONS} divisions at once.`;
  const names = value.map((v) => String(v ?? "").trim().replace(/\s+/g, " "));
  const seen = new Set<string>();
  for (const n of names) {
    if (!n) return "Give every division a name.";
    if (!DIVISION_RE.test(n)) return "Division names are 1 to 30 characters (letters, numbers, spaces and simple punctuation).";
    if (seen.has(n.toLowerCase())) return `Two divisions are called ${n}. Give each one its own name.`;
    seen.add(n.toLowerCase());
    const full = divisionName(eventName, n);
    if (full.length > 60) return `"${full}" is too long. The name and division together can be up to 60 characters.`;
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
