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
  /** Banned players can use the site but can't enter leagues or tournaments. */
  banned_until: number | null;
  ban_reason: string | null;
  /** In-game name (e.g. Activision ID). Null for older accounts that haven't added one. */
  ign: string | null;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: User | null };
};
