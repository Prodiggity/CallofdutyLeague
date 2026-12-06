// Deleting an account, used by admins (Admin page) and by players deleting their own account.

/**
 * Deletes a player and tidies up everything that points at them. Teams they own pass to their
 * longest-serving teammate (or are removed if they were alone); events they host pass to handoverId.
 * Returns a message if the account can't be deleted right now, otherwise null.
 */
export async function deleteAccount(db: D1Database, t: { id: number; username: string }, handoverId: number): Promise<string | null> {
  // Teams they own: hand the team to the longest-serving teammate, or remove the team if they're alone.
  const captained = await db
    .prepare(
      `SELECT t.id, t.name,
              (SELECT m.user_id FROM team_members m WHERE m.team_id = t.id AND m.user_id != ? ORDER BY m.joined_at LIMIT 1) AS next_captain,
              EXISTS (SELECT 1 FROM event_teams et JOIN events e ON e.id = et.event_id
                       WHERE et.team_id = t.id AND e.status = 'in_progress') AS in_event
         FROM teams t WHERE t.owner_id = ?`,
    )
    .bind(t.id, t.id)
    .all<{ id: number; name: string; next_captain: number | null; in_event: number }>();
  const stuck = captained.results.filter((tm) => tm.next_captain === null && tm.in_event);
  if (stuck.length)
    return `${t.username} is the only player on ${stuck.map((s) => s.name).join(", ")}, which is playing in an event right now. That team needs another player first, or the event has to finish.`;

  const statements: D1PreparedStatement[] = [];
  for (const tm of captained.results) {
    if (tm.next_captain !== null) {
      statements.push(db.prepare("UPDATE teams SET owner_id = ? WHERE id = ?").bind(tm.next_captain, tm.id));
    } else {
      statements.push(
        db.prepare("DELETE FROM team_invites WHERE team_id = ?").bind(tm.id),
        db.prepare("DELETE FROM team_members WHERE team_id = ?").bind(tm.id),
        db.prepare("DELETE FROM event_teams WHERE team_id = ?").bind(tm.id),
        db.prepare("DELETE FROM event_signup_requests WHERE team_id = ?").bind(tm.id),
        db.prepare("DELETE FROM images WHERE kind = 'team' AND ref_id = ?").bind(tm.id),
        db.prepare("DELETE FROM teams WHERE id = ?").bind(tm.id),
      );
    }
  }
  statements.push(
    // Events they host, and teams they signed up, are handed to handoverId.
    db.prepare("UPDATE events SET organizer_id = ? WHERE organizer_id = ?").bind(handoverId, t.id),
    db.prepare("UPDATE series SET host_id = ? WHERE host_id = ?").bind(handoverId, t.id),
    db.prepare("UPDATE event_teams SET registered_by = ? WHERE registered_by = ?").bind(handoverId, t.id),
    db.prepare("DELETE FROM team_invites WHERE user_id = ? OR invited_by = ?").bind(t.id, t.id),
    db.prepare("UPDATE event_admins SET added_by = ? WHERE added_by = ?").bind(handoverId, t.id),
    db.prepare("DELETE FROM event_admins WHERE user_id = ?").bind(t.id),
    // Announcements they posted stay, without an author name.
    db.prepare("UPDATE event_announcements SET author_id = NULL WHERE author_id = ?").bind(t.id),
    db.prepare("DELETE FROM notifications WHERE user_id = ?").bind(t.id),
    db.prepare("DELETE FROM user_achievements WHERE user_id = ?").bind(t.id),
    // Captain and coach titles they held: the captain title goes back to each team's owner.
    db.prepare("UPDATE teams SET captain_id = owner_id WHERE captain_id = ?").bind(t.id),
    db.prepare("UPDATE teams SET coach_id = NULL WHERE coach_id = ?").bind(t.id),
    db.prepare("DELETE FROM images WHERE kind = 'user' AND ref_id = ?").bind(t.id),
    db.prepare("DELETE FROM team_members WHERE user_id = ?").bind(t.id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(t.id),
    db.prepare("DELETE FROM users WHERE id = ?").bind(t.id),
  );
  await db.batch(statements);
  return null;
}
