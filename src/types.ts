export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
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
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: User | null };
};
