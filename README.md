# CoD Amateur League

A hub where amateur Call of Duty players sign up, build teams, and (soon) compete in leagues and tournaments.

## What's here so far

- **Accounts:** sign up with a username, email and password; log in with username or email; log out.
- **Teams:** create a team (you become captain), invite players by username, share a join link, accept/decline invites, remove players, hand over captaincy, leave or disband a team. Teams hold up to 10 players.

## How it's built

- One **Cloudflare Worker** (`src/`) using [Hono](https://hono.dev) for the `/api/*` routes.
- Plain HTML/CSS/JS pages in `public/`, served by the same Worker as static assets.
- A **Cloudflare D1** database (tables in `migrations/`).
- Passwords are hashed with PBKDF2-SHA256 (100,000 iterations, random salt per user) and never stored as typed.
- Logins use a random session token in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie that lasts 30 days. Only a SHA-256 hash of the token is stored in the database.
- Repeated failed logins (10 in 15 minutes for the same username/email) are temporarily blocked.

## First-time setup on Cloudflare

You need Node.js 20+ and a Cloudflare account.

```sh
npm install
npx wrangler login                 # opens a browser to sign in to Cloudflare
npx wrangler d1 create cod-amateur-league-db  # creates the database and prints a database_id
```

Paste the printed `database_id` into `wrangler.toml` (replace `REPLACE_WITH_YOUR_D1_DATABASE_ID`), then:

```sh
npm run db:migrate:remote          # creates the tables in the real database
npm run deploy                     # publishes the site
```

Whenever a new file is added to `migrations/`, run `npm run db:migrate:remote` again before deploying.

## Running it on your own computer

```sh
npm install
npm run db:migrate:local
npm run dev                        # then open http://localhost:8787
```

## Sharing a Cloudflare account with other apps

This site deploys as its own Worker named `cod-amateur-league` with its own database `cod-amateur-league-db`.
`wrangler.toml` sets no routes or custom domains, so it only answers at `cod-amateur-league.<your-subdomain>.workers.dev`
and can't take over another app's address. A deploy only replaces a Worker with the exact same name.
