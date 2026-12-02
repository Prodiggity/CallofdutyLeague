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
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: User | null };
};
