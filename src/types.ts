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
  can_host: boolean;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: User | null };
};
