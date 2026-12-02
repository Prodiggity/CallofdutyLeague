export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Email sending (see src/email.ts). All optional: set as secrets in Cloudflare. */
  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;
  EMAIL_FROM?: string;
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
  /** Banned players can use the site but can't enter leagues or tournaments. */
  banned_until: number | null;
  ban_reason: string | null;
  /** In-game name (e.g. Activision ID). Null for older accounts that haven't added one. */
  ign: string | null;
  /** True once the player has clicked the link emailed to their current address. */
  email_verified: boolean;
  /** Activision ID (Name#1234567), unique. Null until the player adds it in Settings. */
  activision_id: string | null;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: User | null };
};
