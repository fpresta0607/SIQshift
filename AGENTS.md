# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

## The product model, so you don't restore a dead one

**There is no manual timer.** Recording is automatic: the OS monitor's own
working/idle/locked/suspended boundaries open and close sessions, and the consent
toggle (`MonitorSettings.enabled`, on by default) is the product's only on/off.
Anything that reads like start/stop, an away prompt, a suggested start, or a
running-timer conflict belongs to the retired model. `POST /sessions`,
`/sessions/:id/stop`, and `/sessions/current` still exist but are deprecated and
called by nothing shipped; the live write path is `POST /sessions/observed`.
Legacy rows keep `attribution = 'manual'` and are never rewritten.

Reporting measures **active time** (the union of a person's working intervals — the
leaderboard headline, never exceeding wall clock), **agent time** (the summed agent
runtime, so parallel agents legitimately exceed active time), and **leverage**
(agent ÷ active); concurrency splits active time into t0/t1/t2/t3+ plus the agent
runtime that fell outside the person's presence. **Recorded** is a fourth thing and not a
measurement of either: it is whole `time_sessions`, quiet inside them included, so
`recorded - active` is time away from the keyboard and never agent time. The All-stats card
had claimed that difference *was* unattended agent time from `recorded > active` alone, on
days whose measured agent time was zero, and the page now shows recorded time nowhere: the
Today card on the home screen is its only reader, and the API still serves it for older
desktop builds. A session is still attributed whole
or not at all by `time_sessions.attribution`. The README's "How session tracking works"
section is the authoritative prose; keep it true when you change the model.

**All stats is one page, and every stat on it is shown once.** `DashboardView`
(`@siqshift/shared/dashboard-view`) replaced the Humans and Agents tabs and the person card, which
repeated agent time, the agent list, the chart and, in a workspace of one, the whole team. The page
answers for one subject - the team, or the person picked on its People board - and every card
follows it; the board stays the team's because it is the picker, and a workspace of one draws no
board and answers for its one member.
It shows three totals - tokens, active time and agent time - and each time total carries one plain note saying what it counts.
Recorded session time is not on it in any form: no total, no note under a person's totals, no Projects card and no Quiet time row in the apps card.
The page reads every project and has no project filter, and the board names no project beside a person.
Time is always worked out, with the default project (`General`) holding what nothing claims, so neither app's main screen nor All stats asks for or filters by a project (issue 220): do not bring back a picker, a pin or a project filter.
The board's tokens cell states in and out on two lines with no total line, while ranking by tokens and the cell's bar still follow the total.
Do not bring back a tab, a count tile that restates how many
rows a card holds, or a second chart: issue 161 removed each as a repeat. The agents' cards read
`/reports/agent-shifts` (`userId` names the person picked) and **that response is aggregates
only.** A group states its totals and a `groupKey`; the shifts behind it are a separate paged read,
`GET /reports/agent-shifts/rows`, made when a reader actually opens a drawer, under the same range,
scope and person the heads were totalled with. Sending every shift to draw four numbers per group
was this endpoint's whole payload, and on an all-time range it was the largest single response the
product made. A group's held share renders only once a commit is decided, never as "pending". The
roster (`agents` table, `/agents` routes) remains the identity model and the deployed desktop
builds still read the old report routes, so the API keeps serving them; only the surfaces moved.

**`/reports/agent-shifts` serves a `people` board, and the dashboard's People board draws each
person's tokens from it** (issue 165): `tokens` is null for someone whose shifts reported none, and
absent when the API reads no usage, which hides the column. `people` is computed *before* `userId`
narrows anything (`agentShifts` authorizes `userId` and then reads without it, because
`normalizedQuery` would otherwise push it into the SQL), and so is the per-session usage read that
sums each person's tokens; the picked person's groups and totals still sum only their own shifts.
The person filter is server-side, because `heldRate` is derived from commit verification states
the client never receives.

**The dashboard's Live now card answers "who is running an agent right now", from `GET
/reports/agent-sessions/live`.** The live view is one group per person with at least one running
session; a person with none is absent, never a stale row, and browser spans are excluded by the
same `rosterEligibleSource` rule as everywhere else. Each row's `description` is composed once,
server-side, from captured facts alone (runtime, attested model, the project or codebase the
directory resolved to, how long the session has been up): there is no summary field behind it.
The server still sends `description`, but the card no longer draws it: each tile shows only the
captured facts (`repo`, `project`, `model`, `startedAt`, `state`), grouped by runtime, and no
summary is invented on the client. The read lists only running rows heard from inside the
30-minute staleness window, so a session silent for longer never appears live, though no write has
ended it. In the dashboard's repos the ordering is project-tie first: group heads keep the
label-less group last, and within a drawer the project-tied shifts read above the untied ones
(which stay visible below, sorted not hidden);
the drawer cursor therefore carries `projectTied` beside its `startedAt`/`id` pair, and a cursor
sent without it reads as untied.

**The web page is the desktop app's screen, not a second design.** It opens on the same clock card
and Today card, and files the dashboard and the session history behind the
same **All stats** button; projects, the invite code and signing out
live in a settings panel with the desktop's groups. Three things the desktop draws have no
synced data behind them and so are absent rather than faked on the web: the plan quota dial
(`quota.rs` shells out to the local CLI and uploads nothing), this machine's live recording
state and open stretch, and the OS icon for a plain app. What the web *can* say from
`GET /me/stats` it says in the desktop's own components.

A codebase reaches every member as a **label** - the last segment of a repo root or working
directory (`repoLabel`), when that segment names a codebase - while the path itself stays under the
`repoRoot` rule.
An agent row is labelled by the repository its identity is keyed on rather than by its directory
(`agentCodebaseLabel`): the repository's own name from a remote key, the directory's last segment
from a path key, and the directory itself only when there is no key at all.
That is one definition, read by the roster view, by the default name the API mints and by
scripts/repair-agent-identity-by-remote.mjs, so a row whose root is one worktree still renders the
whole repository's name and a repaired roster reads exactly like a freshly minted one.
A shift names its codebase through `shiftCodebase`, the one rule every agent surface reads (the shifts map, the live view and its description, the paystub's repos): its first commit's repository, else the repository its identity is keyed on, else its working directory.
The identity outranks the working directory because a worktree's folder is named for its task: a goblin's `.worktrees/gb-ra-ci-speed` is not opaque enough to read as a run, so reading the folder first split one repository into a group per task.
Groups are keyed case-insensitively, and a label matching the identity's in all but case takes the identity's spelling, so a checkout's capitalisation never splits a repository in two.
A home folder or the temp tree names no codebase (`isHomeOrTempDirectory`), unless a remote does: a session opened in `~` works on whatever it is asked to, and test harnesses make throwaway repositories in temp by the dozen.
Whatever still names nothing groups last, split by `nullCause` (`no-working-directory`, `home-or-temp-directory`, `unidentified-run-directory`) so one bucket never hides two answers; there is no default codebase, just as `resolveProjectForCwd` returns null rather than falling back to a project.

Agents are durable identities, not rows per run: one `agents` row per `(organization, owner, source, repo_key)` - one person's harness working one **repository** - and each `agent_sessions` row is one of its shifts.
The operator is the authenticated uploader, so the dimension costs each runtime nothing.

`repo_key` is the repository's normalized git remote (`github.com/owner/repo`), and `identityRepoKey` is the one place it is composed.
Nothing else is stable: every worktree is its own path, and a second checkout of one repository under another directory name shares no basename with the first.
Keying on `repo_root` minted an agent per path while the name - the last path segment - rendered them all the same string.
Keyed by path, displayed by basename; that defect was reported twice before the remote replaced it.
A repository with no remote keys on `path:<root>` verbatim, which is both the honest answer for a local-only repo and exactly the identity it had before, so `0016`'s `'path:' || repo_root` backfill lands on the key the code composes.
`repo_root` stays on the row as evidence of where the work happened and is never keyed on again.

A null `repo_key` is that operator's unassigned bucket, a real roster row that several shifts share.
A bucket never claims a codebase in place: when a commit names one, `graduateAgentForSession` mints that codebase's identity and re-stamps only the shift that produced the commit, because the bucket's other shifts are not evidence of it.
A commit names a directory and nothing else, so graduation can only ever mint a path key - which is why it refuses to re-home a shift off a remote-keyed identity, and why `scripts/repair-agent-identity-by-remote.mjs` exists to fold path-keyed rows onto the remote they share.
That script reads the remote from checkouts on the machine running it, because the remote is not in the database and never has been.
`project_id` stays on the row as a re-derivable attribute and never as identity.
A working directory named after a run rather than a codebase - a per-run worktree such as `<hash>.git/worktrees/<ULID>` or a treehouse `<slug>-<6hex>` - names no codebase, so a shift with no remote either lands in that bucket instead of minting a row each (`repoLabel`, `identityRepoRoot`); with a remote it reaches its repository's row normally, and `OPAQUE_SEGMENT` only ever decides a label.
Both partial uniques exclude retired rows, and `upsertForKey`'s ON CONFLICT `targetWhere` must restate each index's predicate exactly - postgres matches an arbiter to a partial index by that predicate, and a mismatch passes every mocked repository and then fails every insert.
A model is an attribute of a shift, never an identity: `agent_sessions.model` says what the runtime
was driving, and neither it nor `source` is ever derived from the other. Browser spans are attention
rather than payroll, so `rosterEligibleSource` keeps them off the roster, and `collectMembers`
applies the same predicate to the member measurement, so a tab held open never reclassifies a
person's presence as agent-assisted in the concurrency split. Commits made during a
shift are captured at its end and verified later on the same machine
(`pending -> merged|reverted|orphaned`, terminal, never regressing).

## The agent-runtime roster is data, not code

`packages/shared/src/agent-runtimes.json` is the single declaration of every runtime
SIQshift knows by name. The TypeScript side imports it; the Rust host embeds the same
file (`apps/desktop/src-tauri/src/agent_runtimes.rs`), so the two cannot drift. Add a
runtime there, not in six places.

It is a roster, **not an allowlist**: `agent_sessions.source` is text with a shape
check, so an undeclared runtime is still recorded under its own id. Never reintroduce
an enum for it, and never map an unknown runtime onto `other`.

A runtime is identified by its capture path, never by a payload's shape or by its model.
Hook registrations pass `--source` because their payloads are not runtime identities.
Codex terminal capture instead reconciles held writer locks with local app-server metadata.
A raw process is evidence that an executable exists, not that an agent session exists, so it never creates a session.
Runtime and model are independent; neither is ever derived from the other.

## What actually closes a segment

`SegmentBuilder::apply` is the whole capture path, and three things end an
active span: a change of state, a change of the app in front, and
`MAX_OPEN_ACTIVE_SECONDS`. Only the first existed once, and it is why
`activity_segments` was empty in production for the app's whole life: a machine
in continuous use never changes state, so one span sat in memory and the spool
file was never created. If you touch the fold, keep all three, and keep idle
spans **whole** - `SessionTracker` measures quiet time from the open idle span's
start, so splitting one stops sessions ever closing.

`running` means "the tasks were started"; `observing` means "polls are still
landing". A poll task that panics leaves its `JoinHandle` in place, so only
`observing` may be read as recording. `recordingState` in `RecordingPanel.tsx`
is the single derivation every surface reads, and each surface's wording comes
from a table keyed by it. Do not re-derive it locally: that is exactly how the
timer once said RECORDING above a card reading "Turn on recording in settings".

## Sharp edges

- The Rust toolchain lives at `~/.cargo/bin` and may not be on `PATH`. Rust gate:
  `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test`,
  all with `--manifest-path apps/desktop/src-tauri/Cargo.toml`.
- `build.rs` treats *any* build with `debug_assertions` off as a production artifact
  and demands the updater key plus platform signing credentials. So an unsigned
  installer is a `tauri build --debug` bundle
  (`.github/workflows/unsigned-test-installers.yml`), never a relaxed release build;
  `release.yml` runs from `main` only (the `release` environment admits no tag) and
  stops before building when any Windows signing credential or the updater key is
  missing, or when the Apple secrets are only partly set. Release installs update
  from `releases/latest`, so `unsigned-latest` is always published `--latest=false`.
  `src/release_signing.rs` stays fail-closed. Because the test
  installer is a *debug* build, never gate user-facing behaviour on
  `debug_assertions`: that condition is true in the artifact people download.
  `windows_subsystem` was gated that way and every install opened a console window
  behind the app.
- Desktop settings are read with `#[serde(default)]`, so removing a field is safe
  for existing installs, but *adding* one needs a sensible default or old files
  parse into something surprising.
- Migrations are generated, never hand-written: change `packages/database/src/schema.ts`,
  then `pnpm exec drizzle-kit generate --name <slug>` from `packages/database`. The
  snapshots under `migrations/meta` had drifted ahead of the SQL files, so a database
  built only from `migrations/*.sql` did not match `schema.ts` and `generate` - which
  diffs against the newest snapshot, never against a real database - could not see it.
  `0012_path_mapping_kind` closed the last of that drift among generated migrations, and
  CI replays the whole chain against a PostgreSQL service container, which is what keeps
  the SQL honest. Still read the emitted SQL before assuming it is only your change.
  The exception to "generated" is a data migration that rewrites existing rows - `0018`
  through `0021` are hand-written on purpose, because `generate` cannot express one. A
  hand-added file needs its `meta/_journal.json` entry hand-added too, or the migrator
  never sees it and silently skips it. Hand-written DDL also reopens the snapshot drift,
  and one case is open now: `attribution_backfilled_at` is added by `0019`'s SQL but
  declared in neither `schema.ts` nor any `meta` snapshot, so the first `generate` after
  someone declares it emits an `ADD COLUMN` that fails on every database `0019` already
  reached. The chain replay cannot catch this - it only proves the SQL applies, never
  that the snapshots describe it - so hand-written DDL owes a matching snapshot.
  `0022_user_daily_rollups` is hand-written for the same reason the snapshots stop at
  `0017`: `generate` would re-emit `0018`-`0021` as a diff.
- `user_daily_rollups` is a **cache**, and every read path must keep treating it as one.
  A missing row means "read this day live", never "this day was zero", which is why the
  fold writes a row for every member including the quiet ones: any row for a day proves
  the whole organization's day is folded. `planRollupRange` pushes an uncovered day back
  into a live span rather than counting it. Maintenance reads coverage first - the floor a
  named day is measured against has to be the stretch as it stood before anything was
  cleared - and then clears exactly the days it is about to fold, so a failure leaves them
  unfolded rather than stale, and the fold is wrapped so a cache failure can never fail the
  upload that triggered it.
- The rollup boundary is **midnight UTC** and can only be UTC: no timezone is stored
  anywhere, and clients send local-midnight instants as range bounds. A range therefore
  decomposes into a partial head, whole stored days, and a partial tail, which is exact
  only because union, sum and the concurrency sweep are all additive over disjoint pieces
  (`measureTimeMs` + `addTimeMeasurementsMs`, proven in `intervals.test.ts`). Rounding
  happens once at the end, via `roundTimeMeasurement`.
- **Order statistics are not additive and can never be folded.** Median session length and
  `maxConcurrent` cannot be summed out of daily rows, which is why the median moved into
  SQL as `readMedianSessionSeconds` (`percentile_cont`) rather than into the rollup. If you
  ever find yourself adding a median or a max to `user_daily_rollups`, the answer will be
  wrong for every range wider than one day.
- A **project-scoped** report cannot read the fold: active time under a project is presence
  intersected with that project's sessions, and a per-person-per-day row cannot state it.
  `measureMembersMs` falls back to reading the whole range live, and that fallback is load
  bearing - do not "optimize" it away.
- **Retention deletes raw segments, so the fold is the only record of an expired day.** The
  one rule in `services/retention.ts` is that a day's rows may only be deleted once that day
  is folded, and every bound in that file exists to keep it: the sweep folds first, deletes
  strictly inside what it has proved folded, and a pass that folds nothing deletes nothing.
  A day with no stored row is read live, which is what makes the fold safe as a cache - and
  is exactly what makes deleting an unfolded day unrecoverable, because the live read then
  finds nothing and the day reports zero rather than missing. Before adding anything to the
  report path that reads `activity_segments`, check whether a rollup row can answer it past
  90 days; if it cannot, that surface silently reports zero for expired ranges, which is how
  `readAppTotalsForMember`, the project scope and the hourly series' presence line already
  behave by decision. A read from `agent_sessions` is not affected - `/me/stats`'s per-agent
  breakdown keeps its whole history, and saying otherwise understates what survives. A
  **member-scoped** measurement does spend stored days - `readForRange` takes the same
  `userId` predicate the live reads take - so the board and that person's card stay in
  agreement past the window. Dropping that filter would put the whole workspace's hours on
  one person's row.
- `/me/stats` measures from `planStoredDays` and the intervals it has already read, never
  from a second set of span reads: it is polled every sixty seconds by the Today card, so a
  duplicate presence read there is the hot path. `measureMembersMs` is the board's path and
  does read per span, because it holds no full-range rows to reuse.
- The sweep is the **only** thing that extends coverage downward. Uploads fill upward from
  the bootstrap day and refuse anything below it, so history older than where coverage
  started exists only because `RollupService.backfill` walked down to it.
- The held rate is client-attested by design: `POST /shift-commits` records the desktop
  app's `verification` and `verified_at` as given and nothing corroborates them
  server-side (GitHub App/webhook corroboration was considered and rejected as a dead
  model). It is evidence about the work from the machine that did the work, so every surface saying "held"
  labels it that way - the dashboard's per-codebase held share and README's roster section. Do
  not let it quietly become an input to pay without revisiting that decision.
- A repo root is a working directory, so `shiftCommitViewSchema.repoRoot` and the roster
  row's `agentSchema.repoRoot` go only to the agent's owner and workspace admins and are
  omitted - never blanked - for everyone else (`mayReadRepoRoot` in `services/agents.ts`);
  every member still gets the `repoName` label. The New project box's `GET /projects/repositories`
  is narrower still: it reads only the caller's own agents, admins included, because a folder link
  is one person's (`services/project-repositories.ts`). The disclosure sentence naming what leaves the machine is
  stated in `apps/web/src/HelpModal.tsx`, `apps/desktop/src/RecordingPanel.tsx`
  and README's "What is never collected"; the three word it differently, but they must
  all describe the same thing that actually leaves the machine, so change what is sent
  and all three change with it.
- A repo root is a working directory, and since the worktree-attribution fix it is the
  **main repository root** - the parent of `git rev-parse --path-format=absolute
  --git-common-dir` - never the `--show-toplevel` answer, which names a linked worktree.
  `git_evidence.rs` owns this: the hook's `repo_root` and `discover_repo`'s `RepoLocation.root`
  resolve the main root, `RepoLocation.toplevel` keeps the worktree itself because HEAD and
  the shift's commit range live there (`commits_in_window` must run at the toplevel - a
  worktree's commits are invisible to the main checkout's HEAD), and verification runs at
  the main root so a captured commit outlives worktree cleanup. A common directory not
  named `.git` (submodule, bare repo, custom `GIT_DIR`) falls back to the toplevel answer.
  Attribution resolves in a fixed chain - repoRoot path, then cwd path, then the
  repository's remote against `project_path_mappings.repo_url` through
  `resolveProjectForRemote`, then (agent shifts, server-side) the one project this
  operator's own shifts of that repository key already carry (`listProjectsForRepoKey`) -
  so a worktree stored outside every mapped root still lands on its repository's project.
  Never key any of it off the session name or worktree directory name. Time the chain
  never placed is stored under the default project and counts in that project's row in
  every breakdown (`buildProjectRows`) and in the session history; the API (`GET /reports`,
  `/reports/leaderboard`, `/me/stats`) and the CSV export still carry `attributedSeconds`
  and `unattributedSeconds`, with `attribution = 'default'` as the unattributed bucket.
- Attribution history was rewritten once by migration `0018_backfill_worktree_attribution`,
  and the audit trail of that rewrite is two columns, not one: `original_project_id` (0017)
  holds what a moved row held before, and `attribution_backfilled_at` (0019) marks that a
  pass moved it at all - because a row moved out of *unattributed* has a null old value, and
  a null is a value. Key the revert on the marker, never on `original_project_id` alone; the
  one UPDATE that reverts every moved row is in 0019's header. `0020` re-stamped the rows
  0019's timestamp heuristic had guessed wrong, and `0021` holds the live
  `backfill_agent_session_worktree_attribution(p_dry_run)` - re-entrant within one
  transaction, matching mapped path prefixes literally rather than through `LIKE` - which
  stays in the database as the deliberate re-run path after mappings change. `DEPLOY.md`
  owns the production apply order and the re-run command.
- The migration folder is not a description of production. Production's
  `drizzle.__drizzle_migrations` holds entries whose hashes match no file on `main`,
  because phase 3 applied migrations that were later rewritten here. Drizzle selects
  work by `created_at` alone and never verifies a hash, so the chain replays onto a
  schema it was not generated against and stops on the first collision. Dry-run against
  a replica built from production's journal before migrating it; see "Production's
  migration journal has entries this repo no longer carries" in `DEPLOY.md`. Nothing
  migrates on deploy, so this is always a deliberate, separate step.
- `siqshift-hook` and the desktop uploader must resolve the spool through the same
  `spool::agent_spool_path()`. When they disagreed, the hook exited 0, wrote nothing
  the uploader could see, and every agent event vanished silently. On macOS that rule
  ignores `XDG_DATA_HOME`: the app starts without it and the hook inherits the login
  shell's. A hook registration counts as connected only while the helper path it names
  exists, and launch repoints a dead one (a first launch from the disk image registers a
  translocated path that vanishes, issue 192). A translocated launch (an `AppTranslocation`
  path component, `is_translocated` in `lib.rs`) never writes the login item and shows the
  move-to-Applications notice (issue 194).
  From macOS 13 start at login is the agent the bundle carries at
  `Contents/Library/LaunchAgents/com.siqshift.desktop.login.plist`, registered through
  `SMAppService` (`login_item.rs`), because a plain plist in `~/Library/LaunchAgents` is listed
  in System Settings under the signer's name (issue 222). Launch removes the old plist, and
  when it was switched off writes `login-item-off` in the data folder, since an agent cannot be
  registered switched off; the Open Login Items button forgets that and registers. The agent
  runs the bundle's executable by name with `--hidden`, so renaming the binary breaks login
  starts. Older macOS and Windows keep tauri-plugin-autostart. The browser host
  and the app share the same rule for `spool::browser_dir()`, so the two cannot
  drift apart the same way.
- `SessionTracker` checkpoints a session once it has been open `SESSION_CHECKPOINT_SECONDS`:
  on an active tick it closes the session at `now` and opens the next at the same instant, in
  the same project. While any agent is active an idle or locked spell never closes a session,
  so without it one session stayed open all day, the server's project-scoped active time
  (presence intersected with closed sessions) read zero, and a session open past 7 days was
  refused whole at close. A project change still closes at the last active moment, as before,
  and no second is lost or counted twice.
- `api.rs`'s `upload_agent_events` sends the explicit `AgentEventUpload` projection, never
  `SpoolEvent` itself: `agentSessionEventSchema` is `.strict()`, so serializing the spool
  struct would 400 every agent-event batch the moment it grew a local-only field, and
  `#[serde(skip_serializing)]` is not the escape hatch because the same impl writes the
  spool file. A new `SpoolEvent` field stays on the machine unless it is added to the
  projection deliberately; the uploader's exact-wire-bytes test pins the field set.
- A drain must never put more on the wire than the endpoint can acknowledge
  inside `ApiClient`'s 20-second timeout. `/agent-sessions` writes one row per
  event, roughly 43 ms each, so the shared 500-row batch needed about 22 seconds
  and timed out; a timed-out pass acknowledges nothing, so the moment a backlog
  reached one full batch the spool could only grow and no agent event reached the
  server again. Agent time read `0s` for days while sessions and segments kept
  uploading and hid it, and the `agent_spool_drained && browser_spool_drained`
  gate stopped shift commits and usage with it. `AGENT_UPLOAD_BATCH_SIZE` keeps a
  batch inside that budget, and the agent drain acknowledges each batch before
  reading the next (`spool::read_pending_batch`), so a pass that fails part-way
  keeps what the server already took instead of replaying the whole backlog.
- Spool-derived evidence (`shift_commits`, and anything modeled on it) is captured
  from the uploader's `upload_once` pass on every platform - not the
  `#[cfg(windows)]`-gated spool replay - and uploads only in a pass that emptied
  the agent spools. `Started` and `Ended` lines can drain in different
  passes, so a persisted sidecar (`shift-windows.json`) carries the open window
  forward. A server rejection of `unknown_session` is retryable up to
  `UNKNOWN_SESSION_ATTEMPT_LIMIT` answers; every other rejection is permanent
  (see `upload_registry` in `uploader.rs`).
- Bridge decoders show absence as absence: a stat the API may not send decodes to
  `null` and renders `-`, never 0 (the deployed API can be older than the desktop
  build). Background polls keep last-good data and surface a banner only after
  several consecutive failures or when there is no data at all - a single failed
  poll must never blip the UI.
- The API deploys before any installer can, so the desktop's response structs in
  `api.rs` never get a new required field: additive fields are always
  `#[serde(default)]` (`AgentShifts` and its group and row structs are the
  current shape of the rule), and a renamed field must keep decoding the old
  spelling too. One required field an older API does not send dead-ends the
  whole surface with "The server response could not be read." for every
  installed build - which is exactly what a required `active` in the agents
  report's headcount did to the Agents tab when that rename deployed. The
  `bridge.ts` decoders hold the same line on the webview side: an absent field
  decodes to `null`/`[]`, never a crash.
- Claude Code's SessionStart/SessionEnd hook payloads carry no model key (verified
  live against Claude Code 2.1.233 on 2026-08-15: the payloads carry `session_id`,
  `transcript_path`, `cwd`, `hook_event_name`, and `source`/`reason` only; `model`
  is documented on the statusline JSON, not the session hooks). The payload's
  `transcript_path` is the repair path: every assistant entry in the transcript
  names its own model, so the desktop's transcript reader backfills it. Registration
  is SessionStart/SessionEnd only, so the transcript is also the shift's liveness:
  `agent_usage.rs` spools one plain heartbeat per `ACTIVITY_HEARTBEAT_SECONDS` of
  entries, stamped with the entry's own time. Before it, a live-delivered Claude Code
  shift never outlived the 30-minute staleness window, and only a late upload read longer.
  Activity after the server ended the current shift - past the staleness window, or
  after an end, which `claude --continue` follows under the same session id - opens a
  continuation shift, `<session id>~<unix start>`, carrying the hook's repository so it
  keys the same identity and project; the hook's next end closes it. Without it a
  goblin lost every minute after its first wait on CI. Commits and token counters stay
  on the session's own row.
- `/agent-sessions` must answer a full 500-event batch inside `ApiClient`'s 20-second
  timeout, because installed desktops older than `AGENT_UPLOAD_BATCH_SIZE` still send
  500 at a time and a timed-out batch is re-sent forever. Ingest writes a batch's shifts
  side by side (`concurrentShifts`), each shift's own events in event order. The staleness
  rule is applied in event time on every write (`lapsedBefore`), so a backlog measures
  what a live upload would have, and never on the server's clock: a desktop behind on its
  uploads splits one shift's events across batches, and an end the server wrote between
  them turned away every heartbeat in the next. Reads that ask what runs now compare
  `lastEventAt` with `AGENT_STALE_WINDOW_MS` instead. Never let a heartbeat reopen or
  extend an ended row: the transcript reader's model heartbeat and Codex heartbeats are
  stamped at read time and legitimately arrive after a real end.
- A live Codex terminal is a held `~/.codex/thread-writer-locks/<thread>.lock`, not a
  `codex.exe` process. `codex_sessions.rs` reads local state-only app-server metadata
  for held threads and admits only `cli` and `exec`, excluding app-server, editor and
  subagent threads. The lock's modified time distinguishes terminal lifecycles and
  resumes; lock disappearance emits the end. Missing metadata defers a start rather
  than inventing cwd, model, project, or a session.
- The desktop force-installs the browser extension via the HKCU
  `ExtensionInstallForcelist` policy (`browser::sync_extension_policies`), but only
  when the store ids are compiled in (`SIQSHIFT_CHROME_EXTENSION_ID` /
  `SIQSHIFT_EDGE_EXTENSION_ID` repo vars), so nothing happens until the extension is
  published and the vars are set. `MonitorSettings.browser_auto_install` (default on)
  is the opt-out: removing the policy entry is what uninstalls the extension. Firefox
  has no force-install path until an AMO listing exists and keeps the manual flow.
- The site's Windows and Mac download links are hard-coded
  `releases/latest/download/<fixed asset name>` URLs, kept true by `release.yml`'s `publish`
  job, which stages those names and makes each release the repository's latest. The site
  never links the `unsigned-latest` test release. Rename an
  asset on one side alone and the button 404s silently; `DownloadInstaller.test.tsx` pins
  both names. Never link a workflow-run artifact publicly: downloading one needs auth.
  The app version lives only in `apps/desktop/src-tauri/tauri.conf.json` and nothing bumps
  it for you, so a fresh build will introduce itself as the last version you shipped.
- Both frontends share `packages/shared`. `styles/brand.css` is a single dark theme
  with no light one to match, so use the tokens rather than literals; it also holds
  `.meter-row`, the four-column scan line (mark, name with a `·` subtitle, share bar
  or quota dial, duration) that the Today card and the dashboard's Projects, Apps
  and split lists read a breakdown in, and `.tv-row`, the dashboard's board line (a
  mark, a name over a short subtitle, then measures under column heads) that the
  repo heads (six cells, `.tv-repos .tv-row`, with no share bar) and runtime rows
  are drawn in. Shared React lives behind three entries and
  **never** `src/index.ts`: `./webgl-shader` (the background) and `./ui` (the
  hourly chart, `MeterRowItem` and the row builders, the runtime marks, the repo
  drawers). The third, `@siqshift/shared/dashboard-view` (the one-page dashboard
  both apps and the home page's example draw), stands alone because it imports from `./ui`, so
  re-exporting it from there would make the two modules import each other.
  React and three are those entries' optional peers, so re-exporting any
  from `src/index.ts` would start pulling them into the API; `tsconfig.browser.json`
  is the project that compiles them, and the modules they import from `src` are
  emitted by both projects with identical JS, since `lib` decides what type-checks
  and never what is written. Every one of those components shipped as hand-synced
  copies first, and a fix landed in one app and not the other twice before the
  background became one file; the same applies to anything else drawn twice.
  The background's wave normalises each axis by its own
  extent and scales x by `WAVE_ASPECT`, the landscape hero it was drawn at -
  `min(resolution.x, resolution.y)` picks the *width* once this app's window is
  portrait (it opens at 1200 by 700 but resizes down to 400 wide) and stretches
  every band into a straight streak.
- A claim about what a page looks like is checked in a real browser, never in jsdom
  and never against source text. `tests/browser` drives Chromium over the apps' own
  stylesheets and the real shader (`pnpm test:browser`, and the tail of `pnpm test`;
  CI installs chromium first). jsdom has neither a layout engine nor WebGL, so a
  rule about columns and a shader's scale both pass there whatever they render.
- The API (Railway) is a manual push, but the web dashboard is not: Vercel's Git
  integration deploys production on every merge to `main` (seen 2026-10-07, three
  seconds after a merge). So a merged web change that needs a newer API is live
  before the API is, and production can run two different commits of
  `packages/shared`. Because the report filters are `.strict()`, a newer web
  bundle sending a parameter an older API does not declare gets a bare `400`.
  Deploy the API first, or merge web changes that need it only once it is out.
  Check what is deployed before debugging a live report failure; see
  "Deploy the API and the web dashboard together" in `DEPLOY.md`.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.

`CLAUDE.md` is a pointer to this file: edit `AGENTS.md` only and never replace the pointer.
Plans live in `docs/plans/`; when one ships, prune it from here and fold the durable knowledge
it earned into the sections above.

Disambiguation: the agent-runtimes.json roster is runtime declarations; the `agents` table is worker identities.
