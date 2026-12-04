# CoD Amateur League

A hub where amateur Call of Duty players sign up, build teams, and compete in leagues and tournaments.

## What's here so far

- **Accounts:** sign up with a username, in-game name (unique, editable in Settings), email and password; log in with username or email; log out. Older accounts without an in-game name are asked to add one, and a team can't sign up for an event until everyone on its active roster has one. Match pages have a Lineups tab listing both teams' in-game names.
- **Account security:** "Forgot your password?" on the login page emails a one-time reset link (works for 1 hour; using it logs the player out everywhere). New players get an email to confirm their address, and once email is switched on they must confirm it before signing up for or hosting events (a dashboard banner has a "Send a new link" button). Settings has an **Account & security** tab to change email (password needed; the old address is told), change password (logs out other devices), log out other devices, or delete the account. Admins can make a one-time reset link for a locked-out player under Manage on the Admin page (works for 24 hours) and see who hasn't confirmed their email. Rate limits stop password guessing and spam: 30 logins per 15 minutes per IP plus 10 failed tries per account, 5 sign-ups per hour per IP, 3 reset emails per account per hour, 20 messages a minute, and a general 120 changes a minute per player. Requests from other websites are refused, and every page sends security headers (`public/_headers`). Banned hosts and event admins can't run their events while banned, and a host can only delete an event before it starts (after that only site admins can, so results and trophies can't be wiped).
  - *Email setup:* see `src/email.ts`. Set the Worker secrets `EMAIL_FROM` plus either `RESEND_API_KEY` (resend.com, needs your own domain) or `BREVO_API_KEY` (brevo.com, can send from one verified address). Without them the site works as before: nothing is emailed, confirming email isn't required, and admins hand out reset links.
- **Game IDs** (Settings > Game IDs, shown on profiles): Activision ID (required to play in leagues and tournaments, like the in-game name), plus optional PlayStation Network ID, Xbox Gamertag, Battle.net BattleTag and Steam friend code. Each ID can only belong to one player, and they're locked while the player is in an event that's in progress, so ringers can't be swapped in.
- **Player profiles** (`/player?u=<username>`, public): picture, username, in-game name, current teams and roles, member since, badges
  (looking for team, platform, preferred role (SMG, AR or Flex), banned while a ban is active, never the reason), social links, bio, match and map record,
  trophy case (champion, runner-up, 3rd, top 4, top 8), events they're in now, recent matches and the 5 most recent past teams. A match or trophy counts
  for a player if they were on that team when it happened (past teams are recorded automatically from now on). Team owners can invite
  the player from their profile. Players edit their details in Settings. Usernames across the site link to profiles. The username in
  the menu opens your dashboard, with a number next to it counting unread notifications, unread messages and team invites waiting for an answer.
- **Twitch streams:** players add their Twitch name under Settings > Public profile; their profile links to it (with a "● LIVE" badge while they're live). Profiles don't embed the stream (Richard's choice). Players can untick "Let the site feature my Twitch stream" to never be featured. The **home page features one stream a week** (weeks start Monday 00:00 UTC), picked at random from players who are live on Twitch at the time. While the featured player is offline, the home page shows another player who is live (the same one for the hour) and the featured player gets the spot back when they go live; with nobody live the section is hidden. Banned players and players who untick the box are never shown. Admins see this week's pick on the Admin page, with "Pick again at random" and "Check Twitch now". On the same card an admin can switch to **Hand-pick a stream**: type a player's username or any Twitch channel, and it's featured until they switch back to "Random each week" (banned players and players who switched featuring off can't be picked). While the hand-picked stream is offline the home page fills in with a live player, the same as random mode. Without the Twitch keys a hand-picked stream is always shown, since the site can't tell if it's live.
  - *Twitch setup:* knowing who is live needs a free Twitch app (dev.twitch.tv/console/apps). Set the Worker secrets `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`; the cron then asks Twitch every 5 minutes. Without them the featured stream stays hidden (profiles still link to Twitch). The Admin page card has step-by-step instructions.
- **Free Agents** (`/free-agents`, public, in the top menu): every player with "Looking for team" switched on in Settings, with
  picture, username, in-game name, platform, role, current team tags and bio. Search by name and filter by platform and role.
  Team owners can invite a player straight from the list. Banned players are hidden until their ban ends.
- **Scrim Finder** (`/scrims`, in the top menu): a team owner or captain presses "Post a scrim" and picks a time and a mode (Hardpoint,
  Search and Destroy, Hijacked or all 3). Open scrims are listed in each viewer's own time zone, with a mode filter. The posting team can
  cancel; another team's owner or captain can accept, which notifies the poster (with the accepting team) and removes the scrim from the list.
  Scrims whose time has passed drop off on their own. Banned players can't post or accept.
- **Tournament formats**: hosts pick 4v4, 3v3, 2v2 or 1v1 when creating a tournament (leagues are always 4v4 with subs). For 2v2, 3v3 and 4v4 the team owner or captain picks exactly that many players from the starting lineup when signing up; subs can't play. For 1v1, players sign up on their own with no team (behind the scenes each gets a hidden personal entry that never appears as a team). Only the picked players get the tournament's match record, map count and trophies on their profiles, and the ban and in-game name checks apply to them. The host also picks the game mode: best of 1 plays one mode (Hardpoint, Search and Destroy or Hijack), best of 3 plays one mode on every map or all 3 in the CDL mode order, and best of 5 and 7 always play all 3. The two teams agree on maps from the CDL map pool. Leagues always follow the CDL mode order. Tournaments can be single elimination or double elimination; double has a grand final of any length (best of 1, 3, 5 or 7) and an optional bracket reset. 1v1, 2v2 and 3v3 tournaments are limited to best of 1 or best of 3, grand final included, and 1v1 tournaments are Search and Destroy only.
- **Event pages**: each league or tournament page is split into tabs (Overview, Teams, Standings, Schedule or Bracket, Playoffs) so no page gets too long. Overview shows your own next matches, any disputed scores for the host, and where the event is up to. Standings, Schedule and Teams can show one group at a time, the Schedule shows one week at a time, and the playoffs show the winners bracket, losers bracket and grand final on their own sub-tabs. A tab can be linked to directly, e.g. `/event?id=3#standings`.
- **Announcements** (event page, Announcements tab): the host, an event admin or a site admin posts announcements (a title and up to 2,000 characters), and can edit or delete them. Everyone can read them, logged out too, newest first, and the newest one also shows at the top of the Overview tab. Posting one notifies every player on the signed-up teams (plus the host and event admins) on their dashboard, which also reaches linked players as a Discord DM, and posts it in the event's Discord channel if the host set one up; the host can untick "Notify" to post quietly. Edits don't notify anyone. Banned hosts and event admins can't post while banned. A link like `/event?id=3#announcements` opens the tab.
- **Match pages** (`/match?id=<n>`, linked from every match box, the dashboard's "Report the score" list and profile match history): each match has tabs for Map veto, Scores, Lineups and Chat. **Team A / Team B**: the higher seed chooses (tournament seeds, league playoff seeds); with no seeding (league play) either team presses a button that draws A and B at random. **Map veto**: Team A and Team B ban maps, pick maps and pick sides in the order of the CDL rules' "Map veto" section, from that mode's CDL map pool (the plan is read from the stored CDL rules when A/B is set, so an admin's rule edit applies to later vetoes). Single-mode tournaments use a simple alternating ban/pick veto. The page refreshes every few seconds so both sides see each pick. **Scores**: one score box per team per map (map, mode and side from the veto); once a team has won enough maps (1 in a Bo1, 2 in a Bo3, 3 in a Bo5, 4 in a Bo7) the later maps lock and don't count. One team reports, the other confirms the same map scores (a different map score is a dispute), and the host or an event admin settles disputes or sets scores. **Subs** (leagues only): a team's owner, captain or coach can swap a sub in for a starter for one match; the sub plays the whole series. Subs and the veto lock once a score is reported. The owner, captain or coach of each team (or the player in a 1v1) runs the veto, subs and score reports. When a match is final the site saves exactly who played (the tournament picks, or the starters with any subs swapped in), and only those players get the result and maps on their profiles; older matches still credit everyone on the team at the time.
- **CDL Rules**: every league and tournament uses the official Call of Duty League competitive settings, so events have no rules
  box. A "CDL Rules" button on the Leagues, Tournaments and event pages opens a pop-up with the maps, mode order, map veto, game
  settings and restricted items, a "last updated" date and a link to the
  [official page](https://www.callofdutyleague.com/en-us/competitive-settings). Admins edit the copy on the Admin page. The official
  page builds its content with scripts and blocks automated requests, so the site can't pull it automatically.
- **Inbox** (on the dashboard, with the full chat view at `/inbox`; unread messages add to the number next to your username in the menu): direct messages between players (Message button on profiles,
  or type a username), a **team chat** for each team's players (Team chat button on the team page) and a **match chat** for each match
  between its two teams (Match chat button on the event page; the event host and event admins can read and post there too). Messages
  update every 10 seconds while the page is open. Players can delete their own messages, **block** a player (no direct messages either
  way) and **report** a message. Reports notify the site admins and show under Reported messages on the Admin page, with the messages
  before it, where an admin deletes the message or dismisses the report. Banned players can read but can't send messages.
- **Friends** (`/friends`, from the Friends card on the dashboard): players send friend requests from a player's profile ("Add friend") or by username on the Add friend tab; the other player accepts or declines (declining and removing are silent). The page has Friends, Requests, Sent and Add friend tabs. Friends see each other's online status ("Online now" if they used the site in the last few minutes, otherwise "Last seen ..."; a player can switch off "Show friends when I'm online" in Settings > Profile to always appear "Offline"), current team tags and in-game name, with Message and Remove buttons. The dashboard card shows requests to answer and the 5 most recently online friends. Waiting requests add to the number next to your username, linked Discord players get a DM for each new request, and the sender gets a notification when it's accepted. Blocking a player (either way) stops friend requests and ends the friendship; banned players can't send requests but can answer them. Limits: 200 friends, 50 unanswered sent requests, 30 requests an hour.
- **League tab in the top menu** (Admin page > Site settings > League menu tab): an admin picks the site's own league, and everyone (logged out too, phone included) sees it as the first, highlighted item in the top menu. Pick a league series and the tab opens the series page, so it follows the current season without changes; or pick a single league that isn't in a series. An optional menu name replaces the league's name (up to 24 characters). Choosing "No extra tab" removes it, and a deleted league or series drops out of the menu on its own.
- **Home page** (`/`): what the site is, a sign-up button (or "Go to your dashboard" when logged in), a search box, site totals, tabs for events open for sign-ups, events live now, recent results and recent champions, and the top 5 teams and players.
- **Home page side banners** (Admin page > Site settings > Home banners): admins, and Staff roles with the "Manage home page banners" permission, add pictures that each link to a web address (opened in a new tab, http/https only), change the name, link or picture, reorder them with arrows, or remove them. They show as a column at the left edge of the screen on the home page (the main content stays centred) (a row under it on phones), and the column is hidden when there are none. Pictures keep their shape, up to 520 x 1300 pixels. The Admin page's Site settings tab is split into sub-tabs: CDL rules, Home banners, Sponsors, Footer pages, League menu tab and Featured stream.
- **Rankings** (`/rankings`, in the top menu): team and player leaderboards with Wins, Map record and Trophies views, a name filter and a time filter (All time by default, or the last 30 days, last 90 days, or this year). Counts follow the profile rules: teams get every finished match they played; players get the matches they were saved as playing (or picked for, or on the team for, in older matches) and the trophies of the team they played for.
- **Search** (`/search`, magnifying glass in the top menu): players by username or in-game name, teams by name or tag, and events by name, on Players / Teams / Events tabs.
- **Series** (host seasons): a host's recurring league or tournament, e.g. "Prodiggity League", on its own page (`/series?id=`) with Current season, Past seasons, Champions and (host only) Manage tabs. Leagues and Tournaments pages list them on a Series tab. A host starts a series from the Create League / Create Tournament form ("Start a new series", which makes Season 1) and later clicks "Start Season N" on the series page: that copies the last season's settings, Discord channel and event admins into a new event that is open for sign-ups with no teams. Every team signs up again each season, and seeds, groups, standings and team stats start fresh because they belong to each season's event; past seasons stay viewable. Only one season of a series can be open for sign-ups at a time. Owners and captains of last season's teams get a notification (and the team Discord alert) when the next season opens. The host or a site admin can rename a series, and delete it while it has no seasons. Event pages of a season link back to the series and have a season switcher.
  - *Minor tournaments:* a league's host adds a tournament inside a league (season) from the league's Minors tab or the series page's Manage tab, even without tournament hosting rights. "Only teams in this league can sign up" is on by default (for 1v1 minors: players on those teams). Minors show on the league's Minors tab and the series page's Tournaments tab, and their winners are listed under that season on the Champions tab. They are otherwise normal tournaments (own bracket, results and trophies). Deleting the league turns its minors into stand-alone tournaments.
  - *Play each other more than once:* the host picks how many times teams in a group play each other (once, twice, 3 or 4 times). Each extra time through swaps which team is listed first. "Weeks" still spreads all the rounds (e.g. 8 teams twice = 14 rounds; over 7 weeks that's 2 a week). The setting carries over to new seasons of a series.
  - *League points:* when creating a league the host picks "Points" (default) or "Wins only" (the original table; older leagues stay on it), and whether minors can give bonus points. The choice carries over to new seasons of a series. Points per league match: clean win (3-0, 4-0, or a forfeit win) 15, any other win 10, losing by one map (2-3, 3-4) 5, any other loss 0. Tables rank by points, then head-to-head (points from matches between the tied teams), then map difference, then maps won; playoff seeds and the no-playoffs champion follow the same order. A minor can "count for playoff seeding" (points leagues with minor bonuses on, during league play, 4v4): every league team is entered automatically (no sign-ups; check-in still applies) and, once it finishes, 1st gets 15 bonus points, 2nd 10, 3rd/4th 5. "Just for fun" minors keep normal sign-ups and give no points. The Standings tab shows Bonus and Pts columns.
- **Teams:** created from the dashboard's "Create team" pop-up (name, tag, optional logo and players to invite, all checked before the team is made). Whoever creates a team is its **owner**. The owner invites players (by username or share link), removes players, hands the team
  to someone else, uploads the team logo, disbands the team, and sets the **active roster**: 4 starters and up to 2 substitutes (the owner
  can include themselves). The owner also picks the **captain** (must be on the active roster) and an optional **coach** (a different player).
  The owner and the captain can sign the team up for events and report its match scores. Teams hold up to 10 players.
- **Pictures:** players can upload a profile picture and owners a team logo. The browser crops and shrinks them to 256x256 before upload,
  and they're stored in D1 (`images` table, PNG/JPEG/WebP only, max 300 KB), so no extra storage service is needed.
- **Settings** (`/settings`, gear button on the dashboard): profile picture, username change (once every 30 days, if the new name isn't taken),
  and deleting your own account (password required; the site owner's account can't be deleted). Events a deleted player hosted go to the site owner.
- **Leagues** (`/leagues`) and **Tournaments** (`/tournaments`): separate pages, each with Open for sign-ups (the default), In progress and Finished tabs. Anyone can browse. Admins and approved hosts create events from the "Create League" or "Create Tournament" tab, which only shows for players allowed to host that kind of event. Team captains sign their teams up.
  The organizer starts the event (seeds are drawn at random).
  - *Scores:* the captains of the two teams in a match report its score (maps won); only they can. One captain reports, the other confirms.
    If the second captain reports a different score, the match is flagged as disputed for the host. The host or an admin can set, correct or clear any score.
    Captains see the matches waiting on them on their dashboard.
  - *Event admins:* the host can add players as admins for one event. They can start it, remove teams, set scores and settle disputes
    for that event only (never for a match their own team plays in: settling must be neutral, and this applies to hosts and site admins too), and can't host events themselves. Only the host (or a site admin) can delete the event or change its admins.
  - *Notifications* (on the dashboard): when captains disagree on a score, the host and that event's admins get a notification.
    The menu shows "Dashboard (x)" for x unread. Site admins aren't notified unless they host or help run that event.
  - *League:* every team plays every other team once, in weekly rounds. League matches are best of 5 (default) or best of 7; with playoffs, the host can make the grand final (or final) best of 5 or 7. Table ranks by wins, then map difference, then maps won.
    - Leagues have no upper team limit: the host sets whatever maximum they want. The host picks a number of groups (teams are dealt into groups at random when the league starts; each team plays everyone in its group once) and, optionally, how many weeks league play lasts (rounds are spread over those weeks).
    - Optional playoffs, drawn automatically once every league match has a result: single or double elimination. The host sets how many teams per group make it; for double elimination also how many per group start in the losers bracket, and whether the grand final resets if the losers-bracket team wins. Group winners are seeded first (best record first), then second places, and so on.
    - League results lock once a playoff match has been played or reported. Before that, changing one throws the draw away and redraws it.
  - *Tournament:* single elimination. Byes go to the top seeds when the team count isn't a power of two (2, 4, 8, 16, 32...). There is no maximum team count. Winners advance automatically.
  - A team can't be disbanded while it is playing in an event.
- **Admin page** (`/admin`): admins see every player, choose under Manage whether they can host leagues, tournaments or both, make a player a **partnered host** (can host both kinds while a partner, gets a ★ Partner badge on their profile, and their leagues, tournaments and series show the badge and are listed first in every tab; removing partner status removes the badge and top spot and leaves the separate Can host boxes as they were, and the player is notified either way), ban players from leagues and tournaments (1 day to permanent, with a reason, and lift bans; banned players can still log in, get a notification with the length and reason, and can't sign teams up, report scores or create events, and a team can't sign up while a banned player is on its active roster),
  delete players (optionally also banning their email), and keep a list of banned emails that can't sign up (remove one to undo).
  - The **owner** (`users.is_owner`, the original `Prodiggity` account) is the only one who can make or remove admins, and nobody can ban,
    delete, demote or email-ban the owner. Only the owner can ban or delete another admin. Change `ADMINS_MANAGED_BY` in `src/admin.ts` to let any admin manage admins.
  - Deleting a player: teams they captain pass to their longest-serving teammate (or are removed if empty); events they host pass to the admin who deleted them.
    Blocked if they're the only player on a team that is mid-event (ban them instead).
  - Admin and owner status belong to the account, so they survive username changes.

- **Tournament check-in**: when creating a tournament (or later under "Start time and check-in" on the event page) the host picks a start time and a check-in window: off, or opening 10, 15, 20, 30, 45 or 60 minutes before the start. Check-in closes at the start time. The owner, captain or coach of each entered team (or the player in a 1v1) presses "Check in" on the event's Overview tab; the host or an event admin can check entries in (or undo) by hand on the Teams tab. Everyone entered gets an alert when check-in opens and, if they still haven't checked in, 5 minutes before it closes; the host and event admins get one when it closes. When the host starts the tournament, entries that didn't check in are removed (and told) before the seeds are drawn. Starting needs at least 2 checked-in entries and can't happen before check-in opens. Leagues don't use check-in.
- **Discord alerts**:
  - *Team channel*: a team owner pastes a Discord webhook link on the team's Manage tab. Match ready (tournaments), match times proposed, accepted or turned down, no-show reports and disputes, forfeits, check-in and "made the playoffs" alerts post there, @mentioning the linked owner, captain, coach and (tournaments) picked players.
  - *Event channel*: the host pastes a webhook link under "Discord alerts" on the event page. Check-in opening and closing, the event starting, playoffs starting, disputed scores and no-show disputes post there, @mentioning the linked host and event admins when they need to act.
  - *Linked accounts and DMs*: players press "Connect Discord" in Settings. They're @mentioned in those channels, and if the site's bot is set up every site notification (plus team invites) also arrives as a Discord DM. New direct messages, team chat and match chat messages also send a DM (one per burst: no more until they read the chat). Players can turn either kind of DM off.
  - Webhook links are only shown back as their last 4 digits, and a webhook deleted in Discord is switched off automatically with a notification to whoever added it. Alerts go out right after the action and the one-minute cron sends anything left.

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

## Discord setup (optional)

Team and event channel webhooks work with no setup. To let players connect Discord (for @mentions) and get DMs:

1. Go to https://discord.com/developers/applications, press **New Application** and name it (e.g. "CoD Amateur League").
2. **OAuth2** page: copy the **Client ID**, press **Reset Secret** and copy the **Client Secret**. Under **Redirects** add `https://<your site>/api/discord/callback` (e.g. `https://cod-amateur-league.<your-subdomain>.workers.dev/api/discord/callback`).
3. For DMs: **Bot** page, press **Reset Token** and copy the token. A bot can only DM people it shares a server with, so make (or use) a Discord server for the site and invite the bot to it: **OAuth2 > URL Generator**, tick `bot`, open the link and pick the server. Then in Discord turn on Developer Mode (User Settings > Advanced), right-click the server and **Copy Server ID**.
4. In Cloudflare: Workers & Pages > cod-amateur-league > Settings > Variables and Secrets, add these as **Secrets**: `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and for DMs `DISCORD_BOT_TOKEN` and `DISCORD_GUILD_ID` (the server ID). With the server ID set, connecting Discord also adds the player to that server so DMs reach them.

**Other servers:** once `DISCORD_CLIENT_ID` and `DISCORD_BOT_TOKEN` are set, Settings > Discord, the team Manage tab and the event's Discord box show an "Add our bot to your Discord server" button (Discord's add-to-server page, View Channels + Send Messages). A bot can DM anyone it shares a server with, so members of those servers get DMs without joining the site's server. For other people to add it, turn on **Public Bot** on the app's Bot page.

Optional `SITE_URL` (e.g. a custom domain) sets the address used in links in Discord messages; otherwise the address the site was last visited on is used.

## Running it on your own computer

```sh
npm install
npm run db:migrate:local
npm run dev                        # then open http://localhost:8787
```

## Database changes

The deploy command runs any new files in `migrations/` against the real database before publishing, so schema changes apply automatically on each deploy from `main`.

## Sharing a Cloudflare account with other apps

This site deploys as its own Worker named `cod-amateur-league` with its own database `cod-amateur-league-db`.
`wrangler.toml` sets no routes or custom domains, so it only answers at `cod-amateur-league.<your-subdomain>.workers.dev`
and can't take over another app's address. A deploy only replaces a Worker with the exact same name.
