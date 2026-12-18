// The host's own Discord server invite on a league or tournament.
//
// Only real Discord invite links are accepted (discord.gg/<code>, discord.com/invite/<code> or the old
// discordapp.com/invite/<code>), so the "Join Discord" button can never send players somewhere else.
// Every accepted link is stored in one clean form: https://discord.gg/<code>.

const INVITE = /^(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/|(?:discord|discordapp)\.com\/invite\/)([A-Za-z0-9-]{2,64})\/?(?:[?#].*)?$/i;

export const DISCORD_INVITE_ERROR =
  "That isn't a Discord invite link. Paste an invite like https://discord.gg/abc123 (in Discord: right-click your server > Invite People > copy the link).";

/**
 * Reads a Discord invite from a request value. Returns the clean link, null when it's empty
 * (no link), or { error } when it isn't a Discord invite.
 */
export function parseDiscordInvite(value: unknown): string | null | { error: string } {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (raw.length > 200) return { error: DISCORD_INVITE_ERROR };
  const m = INVITE.exec(raw);
  if (!m) return { error: DISCORD_INVITE_ERROR };
  return `https://discord.gg/${m[1]}`;
}
