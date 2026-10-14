# Operations

This is the day-2 guide for running SignalForge on the machine that hosts
it: what runs when, where its output goes, and how to operate it by hand. The
scheduling half assumes macOS and launchd, which is what the shipped agents use;
the commands themselves are platform-independent. See `docs/RUNBOOK.md` for what
to do when something breaks.

## What runs, and when

Two [LaunchAgents](../launchd/), both user-domain (`gui/<uid>`), never a
LaunchDaemon — they need the user's home for Pi's `~/.pi/agent/auth.json` and
the login Keychain for any Keychain-mapped collector secret (currently the
Tavily key), which only a GUI-session job can reach.

| Job | Label | Schedule | Does |
|---|---|---|---|
| Daily pipeline | `com.dailyintelligence.daily` | 05:30 | Full run: collect → curate → write → validate → publish. Targets completion before 07:00. Runs `pnpm daily`. |
| Incremental ingestion | `com.dailyintelligence.incremental` | 09:00, 12:00, 15:00, 18:00, 21:00 | Ingests new source data and updates the normalized store only. **Never** rewrites the published daily brief. Runs `pnpm collect`. |

## Logs

Both jobs write to `logs/` at the project root:

- `logs/daily.out.log` / `logs/daily.err.log`
- `logs/incremental.out.log` / `logs/incremental.err.log`

The log directory is created by the installer if it does not exist. Logs are
never rotated by the LaunchAgent itself — if that becomes a problem, add a
`newsyslog` rule or a simple size-based rotation to the pipeline script, not
to the plist.

## Installing / uninstalling

```sh
./scripts/install-launchagent.sh     # renders both plists, bootstraps both jobs, verifies they loaded
./scripts/uninstall-launchagent.sh   # tears both jobs down, removes their plists, leaves logs and data alone
```

The installer:

1. resolves the project root from its own location (not your `cwd`),
2. resolves the active `node`/`pnpm` (mise-managed — whatever is actually on
   `PATH` when you run it, not a guessed Homebrew path),
3. validates every resolved path exists and is executable,
4. renders `launchd/*.plist.template` into `~/Library/LaunchAgents/`,
5. `launchctl bootout`s any previous instance, then
   `launchctl bootstrap gui/$(id -u)`s the new one,
6. verifies the load with `launchctl print gui/$(id -u)/<label>`, and fails
   loudly (non-zero exit) if it did not load.

It is safe to re-run at any time.

## Manual triggers and status

```sh
# Kick off a run right now, ignoring the schedule:
launchctl kickstart -k gui/$(id -u)/com.dailyintelligence.daily
launchctl kickstart -k gui/$(id -u)/com.dailyintelligence.incremental

# Check whether a job is loaded and see its last exit status:
launchctl print gui/$(id -u)/com.dailyintelligence.daily
launchctl print gui/$(id -u)/com.dailyintelligence.incremental

# Tail today's run:
tail -f logs/daily.out.log logs/daily.err.log

# Backtest the screener over past days the Curator already judged (shadow only):
pnpm screen --date 2026-09-18
```

## Routing is on

Since 2026-09-19 the screener routes: `gpt-5.6-terra @ screening-v3` withholds
its DROP verdicts from the Curator's default scan, at roughly half the day's
items. See `docs/ARCHITECTURE.md` for the measurement that justified it.

What to watch on a routed day, in `pnpm observe`:

- **`degraded_reason` mentioning screening.** Every screener failure fails open
  to full Curator coverage and says so. A routed day that is not degraded
  withheld only what the trusted version decided to withhold.
- **Audit leakage.** 10% of DROPs are offered anyway; any of them the Curator
  turns into a CANDIDATE is a real false negative. The rate is deliberately
  double the backtest's 5% for the first week. Lower it from telemetry, never
  on a schedule.
- **Rescues.** A withheld item the Curator found through `search_items` and
  decided anyway. Zero is normal; a rising count means the scan is missing
  things the Curator needs.

To revert, set `screening.mode` back to `shadow` in `config/agent.yaml`. Every
item reaches the Curator again on the next run; nothing else has to change, and
no stored row has to be undone.

## What else to watch

- **x-intel feed.** The `x-intel` collector reads `../x-intel/data/xintel.db` read-only.
  A missing, locked or schema-drifted file, or an x-intel hourly run whose latest status
  is `api_failed`, reports DEGRADED and leaves the cursor where it was, so the next run
  re-reads. `~/Developer/setup/scripts/xintel-health.sh` shows the hourly job's state.
- **Manifest cap.** When the daily manifest hits its item cap, the dropped item ids and
  their `source_type` counts are written into `degraded_reason`.
- **Unreadable sources.** A FAILED or DEGRADED enabled collector adds one fixed sentence
  to the brief (「部分來源無法讀取」). It is keyed on collector health, not on
  `degraded_reason`, so a screening fallback does not trigger it.
- **Number grounding.** The Editor may cite a number that appears verbatim in a cited
  source, attributed. A deterministic check logs `brief number grounding` warnings for
  numbers it cannot find; it is advisory and never fails the run. Read the warnings for
  a week before deciding whether to make it a gate.
- **Stale brief.** If today's brief is not finished, the web home page shows the previous
  one under 「今天的整理尚未完成，以下是 M 月 D 日」 instead of presenting it as today's.

## Backup and restore

Backups are Postgres dumps (Stage 2 of the production plan — the Postgres
instance runs in OrbStack via this repo's `compose.yaml`), written to
`backups/` **inside the repo**, never to `/Volumes/Data` — a scheduled
LaunchAgent cannot reliably reach an external volume on this machine.

`pg_dump`/`psql`/`createdb` all run **inside** the `daily-intelligence-postgres`
container via `docker exec` — there is no Postgres client on this host, and
running inside the container also guarantees the client version always
matches the server. Both scripts refuse to run (with the exact
`docker compose -p daily-intelligence up -d` command to fix it) if that
container isn't up, and every `docker` call is scoped to it by name — this
machine also runs other unrelated stacks (miniflux, bark, gemini-balance,
shopmaster, tesla-tv-hub) in the same Docker engine that must never be
reachable from these scripts.

```sh
./scripts/backup-db.sh
```

- Reads connection settings from a repo env file (`.env` by default, override
  with `DAILY_INTELLIGENCE_ENV_FILE`), via the shared `scripts/lib-db-env.sh`.
  `DATABASE_URL` (as set in `.env.example`) is the canonical setting and is
  read first; `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` are the
  fallback when it is absent — one source of truth, not two that can drift.
  A `.pgpass` file works too in place of `PGPASSWORD`; neither is required
  over the other.
- **Loopback guard:** the resolved host must be `127.0.0.1` or `localhost` —
  `compose.yaml` binds Postgres to loopback only, and this machine also runs
  several other people's Docker stacks (miniflux, bark, gemini-balance,
  shopmaster, tesla-tv-hub) in the same engine. A stray or mistyped env value
  pointing anywhere else is refused outright rather than silently dumping or
  restoring into the wrong service's database.
- Writes `backups/<database>-<UTC timestamp>.sql.gz`.
- Applies retention (7 daily, 4 weekly, 3 monthly) using the pure,
  unit-tested `selectRetention` function in `src/ops/retention.ts`. It always
  prints the filenames it is about to prune before deleting them, and refuses
  to delete anything outside `backups/`.

```sh
./scripts/restore-db.sh --file backups/daily_intelligence-20260913T053000Z.sql.gz
```

- Defaults to restoring into a scratch database (`<PGDATABASE>_restore_test`)
  so a restore test can never clobber production by accident.
- Restoring into the real `PGDATABASE` name requires `--force`.
- `--target` accepts only `PGDATABASE` itself (with `--force`), the default
  scratch name, or a name prefixed with `<PGDATABASE>_` — any other value is
  refused. This is the guard against a mistyped `--target` landing on an
  unrelated database on this machine (see the loopback guard above; the two
  together mean this script can only ever touch this project's own
  `daily-intelligence-postgres` database).
- To prove a backup is actually restorable, run the default (scratch) restore
  periodically and spot-check the result — see `docs/RUNBOOK.md`.

## Machine constraints this operations layer assumes

- **Must log in once after reboot.** macOS does not start a user
  LaunchAgent's GUI session automatically; see the Runbook.
- Node/pnpm come from **mise**, not Homebrew, not nvm. The installer resolves
  whatever is active on `PATH`, so keep mise's shims first in `PATH` for the
  shell you install from.
- Postgres runs in **OrbStack**, not Docker Desktop, not a bare local
  install.
- Nothing here opens any port to the Internet; all of this is LAN-local
  automation on a machine that never faces the Internet.
