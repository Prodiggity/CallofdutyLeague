-- The one rule set every league and tournament plays under: the official Call of Duty League
-- competitive settings. Shown in the "CDL Rules" pop-up. Admins can edit it from the Admin page.
CREATE TABLE site_rules (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  content     TEXT NOT NULL,              -- "# Section" lines and "- item" lines
  source_url  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT NOT NULL DEFAULT ''    -- admin's username, or "Automatic sync"
);
-- Copied from the official CDL competitive settings page on 2026-12-02 (Modern Warfare 4, V 1.0).
INSERT INTO site_rules (id, content, source_url, updated_at, updated_by) VALUES (
  1,
  '# Overview
- Every league and tournament on this site uses the official Call of Duty League (CDL) competitive settings.
- Game: Call of Duty: Modern Warfare 4 (2027 CDL season).
- Ruleset: CDL Competitive Settings V 1.0. Map veto process updated November 10th, 2026.
- The CDL says maps and modes may change during the season. The official page always wins if it differs from this copy.

# Maps
## Hardpoint
- Lotus
- Lithium
- Munition
- Reactor U92
- Rooftops
- Sentry
## Search & Destroy
- Coal
- Lotus
- Munition
- Reactor U92
- Rooftops
- Silkworm
## Hijack
- Lotus
- Lithium
- Munition

# Mode order
## Best of 5
- Game 1: Hardpoint
- Game 2: Search and Destroy
- Game 3: Hijack
- Game 4: Hardpoint
- Game 5: Search and Destroy
## Best of 7
- Game 1: Hardpoint
- Game 2: Search and Destroy
- Game 3: Hijack
- Game 4: Hardpoint
- Game 5: Search and Destroy
- Game 6: Hijack
- Game 7: Search and Destroy
## Best of 3
- Game 1: Hardpoint
- Game 2: Search and Destroy
- Game 3: Hijack

# Map veto
- The higher seeded team chooses to be Team A or Team B. Without a higher seed, a coin flip decides who chooses.
- After vetoes, each team may veto one opposing player from hosting.
## Best of 5
### Hardpoint
- A bans one map from pool
- B bans one remaining map from pool
- A picks Map 1 of the remaining maps
- B picks side on Map 1
- B picks Map 4 of the remaining maps
- A picks side on Map 4
### Search and Destroy
- B bans one map from pool
- A bans one remaining map from pool
- B picks Map 2 of the remaining maps
- A chooses side on Map 2
- A picks Map 5 of the remaining maps
- B chooses side on Map 5
### Hijack
- A bans one map
- B bans one map
- Remaining map is played for Map 3
- B chooses side for Map 3
## Best of 7
### Hardpoint
- A bans one map from pool
- A picks Map 1 of the remaining maps
- B picks side on Map 1
- B picks Map 4 of the remaining maps
- A picks side on Map 4
### Search and Destroy
- A bans one map from pool
- B picks Map 2 of the remaining maps
- A chooses side on Map 2
- A picks Map 5 of the remaining maps
- B chooses side on Map 5
- A picks Map 7 of the remaining maps
- A picks side on Map 7
### Hijack
- A bans one map
- A picks Map 3 of the remaining maps
- B chooses side for Map 3
- Remaining map is played for Map 6
- A chooses side for Map 6
## Best of 3
### Hardpoint
- A bans one map from pool
- B bans one remaining map from pool
- A picks Map 1 of the remaining maps
- B picks side on Map 1
### Search and Destroy
- B bans one map from pool
- A bans one remaining map from pool
- B picks Map 2 of the remaining maps
- A chooses side on Map 2
### Hijack
- A bans one map
- B picks Map 3 of the remaining maps
- A chooses side on Map 3

# Game settings
## Hardpoint
- Time Limit: 5 Minutes
- Score Limit: 250 Points
- Match Start Time: 30 Seconds
- Points per Kill / Death / Headshot / Killstreak Kill: 0 Points
- Time to Capture Zone: Instant
- Zone Lifetime: 1 Minute
- Next Zone Reveal Time: 10 Seconds
- Random Zone Order: Off
- Additive Scoring: Off
- Pause Time on Zone Captured: On
- Capture Team Spawn Delay: 3 Seconds
- Number of Lives: Unlimited
- Respawn Delay: 2.5 Seconds
- Suicide Spawn Delay: 1 Second
- Force Respawn: On
- Equipment Protection: Off
## Search & Destroy
- Round Time Limit: 1 Minute 30 Seconds
- Round Win Limit: 6 Rounds
- Round Switch: Every Round
- Win By Two Rule: Off
- Match Start Time: 30 Seconds
- Round Start Time: 10 Seconds
- Bomb Timer: 45 Seconds
- Plant Time: 5 Seconds
- Defuse Time: 7.5 Seconds
- Multi Bomb: Off
- Silent Plant/Defuse: On
- Persistent Plant/Defuse Progress: Off
- Number of Lives: 1 Life
- Retain Killstreaks Between Rounds: On
- Equipment Protection: Off
## Hijack
- Time Limit: 4 Minutes
- Score Limit: 150 Points
- Match Start Time: 15 Seconds
- Points per Kill / Death: 0 Points
- Planted Timer: 30 Seconds
- Deactivate Timer: 3 Seconds
- Score per Tick: 1 Point
- Throw Planted Score: 15 Points
- Carry Planted Score: 30 Points
- Spike Spawn Time: 12 Seconds
- Shot Clock Time: 45 Seconds
- Enemy Carrier Ping Time: 1.25 Seconds
- Number of Lives: Unlimited
- Respawn Delay: 4 Seconds
- Suicide Spawn Delay: 1 Second
- Force Respawn: On
- Equipment Protection: 5 Seconds
## All modes
- Max Health: 100 (Normal), Health Regeneration: Default
- Armor, Weapon Mounting, Last Stand: Off
- Spectating: Player View. Killcam: Off
- Minimap: On. Minimap Radar Always On: Off. Weapon Fire on Minimap: On. Weapon Pings on Compass: Off
- Friendly Fire: On. Team Assignment: Off
- Care Packages, Spawn Camera, Hardcore, Headshots Only, Health Steal, Cranked: Off
- Ammo Magazines on Spawn: Default (3)
- Field Upgrades, Perks and Killstreaks: On (Default charge and score rates)
- Retain Killstreaks on Death: On. Killstreak Delay: 10 Seconds
- Persistent Streak Progress, Wrap Killstreaks, Killstreak Lottery, Equipment Delay: Off
- Battle Chatter: Off. Announcer Dialog: On. Tactical Sprint: On
- Input Swap, Spawn Bot on Death, Callout Pings, Normalize Latency: Off

# Restricted items
## Primary weapons
- LMGs (all)
- Marksman Rifles (all)
- Shotguns (all)
- Sniper Rifles: Astaroth .57, Signal 50
## Secondary weapons
- Launchers (all)
## Attachments
- APEX (all)
- Lasers (all)
- Muzzles: FTAC Lonestar, Expedite Drill L4, SFO Proto-33, Demo Ironshade, XRK Herder 40, FSS Crackdown, FSS IS40, XRK Mil-Tac Suppressor, FSS IS300, Ivanov QR600, DS RKT-90, Gauge-12 Mono, TT Solgae F7
- Optics: Bruen THRM-60 Optic, Schlager Night View Pro, RVX9 Thermo, Luca Stormwatch, Bruen Maestro
- Underbarrels: Miri 40mm, TV Judicator
- Rear Grips: Akimbo
- Barrels: Han 86 Silenced 413mm
## Tactical
- Flash Grenade, Snapshot Grenade, Heartbeat Sensor, Shock Stick, Decoy Grenade, Stim, Screamer Mine
## Lethal
- Drill Charge, Proximity Mine, Zip Gun, Trip Wire, Thermite, Molotov Cocktail, Claymore, C4, Throwing Knife
## Field upgrades
- Portable Radar, DDOS, Munitions Box, Sam Airburst Turret, Riot Shield, Seeker Drone, Inflatable Decoy, Recon Drone, Razor Wire Trap, Tactical Insertion
## Perks
- Perk 1: Quick Fix, Overkill, High Alert, Ghost, Resupply
- Perk 2: Hardline, Birds Eye
- Perk 3: Lethal Reach, Combat Grid, Scavenger, Tracker, Cold-Blooded
## Killstreaks
- UAV, Bomb Glider, Care Package, Impact Warhead, Artillery Beacon, Crossfire, Combat Drone, Counter UAV, Wheelson, Railgun Sentry, Attack Helicopter, Deathstalker, Advanced UAV, Argonaut, Gunship, Air Lockdown',
  'https://www.callofdutyleague.com/en-us/competitive-settings',
  CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
  'Copied from the official CDL page'
);
