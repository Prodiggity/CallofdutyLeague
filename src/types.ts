export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

export interface User {
  id: number;
  username: string;
  email: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: User | null };
};
