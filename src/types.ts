export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  // Discord (all optional; see README "Discord alerts"). Team and event channel webhooks work
  // without any of these. The client id and secret switch on "Connect Discord" in Settings, the
  // bot token sends players their alerts as DMs, and the server id lets the bot add linked players
  // to the site's Discord server (a bot can only DM people it shares a server with).
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_GUILD_ID?: string;
  /** Where Discord's API lives. Only changed for local testing. */
  DISCORD_API?: string;
  /** The site's address for links in Discord messages. Optional: otherwise the address of the last request is used. */
  SITE_URL?: string;
  /** Email sending (see src/email.ts). All optional: set as secrets in Cloudflare. */
  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;
  EMAIL_FROM?: string;
  /** Cloudflare email binding for Contact Us emails (wrangler.toml [[send_email]], see src/contactmail.ts). */
  CONTACT_MAIL?: SendEmail;
  /** Twitch app keys (optional, set as secrets): needed to know who is live for the home page's featured stream. */
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  /** Where Twitch's APIs live. Only changed for local testing. */
  TWITCH_API?: string;
  TWITCH_AUTH_API?: string;
  /** Cloudflare Workers AI (wrangler.toml [ai]): reads scoreboard screenshots into player stats (src/scoreboard.ts). */
  AI?: Ai;
  /** Local testing only: "1" prints emails to the console instead of sending them. */
  EMAIL_DEV_LOG?: string;
}

export interface User {
  id: number;
  username: string;
  email: string;
  is_admin: boolean;
  is_owner: boolean;
  /** Can host leagues / tournaments (admins always can). */
  can_host_leagues: boolean;
  can_host_tournaments: boolean;
  /** Partnered host: can host both kinds, gets a Partner badge, and their events are listed first. */
  is_partner: boolean;
  /** Banned players can use the site but can't enter leagues or tournaments. */
  banned_until: number | null;
  ban_reason: string | null;
  /** In-game name (e.g. Activision ID). Null for older accounts that haven't added one. */
  ign: string | null;
  /** True once the player has clicked the link emailed to their current address. */
  email_verified: boolean;
  /** Activision ID (Name#1234567), unique. Null until the player adds it in Settings. */
  activision_id: string | null;
  /** Admin permissions from the player's Staff role (see perms.ts). Empty for full admins too: use can(). */
  perms: import("./perms").Perm[];
  /** Date of birth (YYYY-MM-DD), private. Null for older accounts until they add it. */
  birth_date: string | null;
  /** True until an older account gives its date of birth; until then it can only look around (see index.ts). */
  needs_birth_date: boolean;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: User | null };
};
