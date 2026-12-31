# Development and QA

Use one worktree per task. Run commands from that worktree's root. The managed
runner installs no packages and performs no migrations at startup.

## Fresh checkout

The root `.nvmrc` selects Node 26 for development and all jobs in the main CI
workflow. Use your version manager to select it before installing dependencies.
With nvm already installed, select the Node version, install dependencies, and start the frontend using the block for your environment (on the owner's multi-session Mac, never run bare `npm ci` — the wrapper fails closed if unavailable):

On the owner's multi-session Mac:

```sh
nvm install \
  && nvm use \
  && ~/.claude/bin/npm-ci-serial \
  && npm run worktree:setup \
  && npm run dev:doctor -- --frontend \
  && npm run dev:managed-client
```

In isolated CI, cloud sandboxes, or other single-user machines:

```sh
nvm install \
  && nvm use \
  && npm ci \
  && npm run worktree:setup \
  && npm run dev:doctor -- --frontend \
  && npm run dev:managed-client
```

The file selects a major line, not an exact patch; Node 26.14.0 is the minimum
(deployed in `deploy/portal.Dockerfile`, which runs the same
check). Doctor reports the actual Node version and rejects a different major or
an older 26.x runtime with instructions to switch and reinstall dependencies. Worktree
setup and creation use the same check; creation checks before fetching or
creating the checkout and again against the new checkout before `npm ci`.
Status and stop remain usable after changing Node versions.

The runner prints the URL, checkout path, commit SHA and assigned ports. Its API,
Vite, debugger and control listener bind to loopback. Ports never silently move.
`npm run dev:client` remains the standalone frontend-only Vite command.

Create another checkout with `npm run worktree:create -- task-slug [destination]` in isolated CI or single-user environments. This fetches origin/main, creates `feat/task-slug`, runs bare `npm ci` (`scripts/dev/worktree.js`), and assigns ports. On the owner's multi-session Mac, do **not** run `worktree:create` (it bypasses the install queue) — instead run:

```sh
slug="my-task"
dest="../wt-$slug"
git fetch origin main \
  && git worktree add --no-track -b "feat/$slug" "$dest" origin/main \
  && (
    cd "$dest" \
      && nvm use \
      && node -e "require('./scripts/dev/runtime').checkRuntime(process.cwd())" \
      && ~/.claude/bin/npm-ci-serial \
      && npm run worktree:setup
  )
```

An interrupted install can be resumed in the new checkout with `~/.claude/bin/npm-ci-serial` on the owner's multi-session Mac (or `npm ci` in isolated CI/single-user machines); do not share `node_modules` between worktrees.

## Test app on this machine

For checking a server change by hand ([the `verify` skill](../.claude/skills/verify/SKILL.md)). Nothing on Railway is needed.

| Command | What it does |
| --- | --- |
| `npm run verify:setup` | Makes a throwaway Postgres on this machine, migrates it and selects it for this worktree. About 40 seconds. Safe to run again. In a cloud session it installs pgvector if that is missing. |
| `npm run verify:app` | Opens the built portal against it with made-up accounts and fake Stripe and Twilio, and stays open. Add `-- GATE_NAME=false` to try a switch, `-- --no-build` to keep the last screen build. |
| `npm run qa:e2e` | Runs every journey against it. |
| `npm run verify:stop` | Closes the test app and deletes the database. |

`verify:setup` and `verify:stop` refuse to run when `.tmp/dev/database.env` selects any other database.

## Dev database

A longer-lived database, or one that must match Railway, is set up here instead. Each such worktree needs its own dedicated Railway dev/preview database.
Provision an empty database or synthetic fixture database, never a production
copy. Database creation is explicit; worktree creation does not spend money or
copy database credentials. Place only the selected dev credentials in the
ignored, permission-restricted `.tmp/dev/database.env`:

```dotenv
WAVES_DATABASE_ENVIRONMENT=preview
DATABASE_URL=postgresql://<dev-user>:<dev-password>@<dev-host>:<port>/<dev-db>
```

The environment label records your selection; it cannot establish a remote
server's identity. Verify the Railway project/environment/service before writing
this file. Never put a production URL here. Use a distinct database for each
worktree, including separate credentials where available.

```sh
chmod 600 .tmp/dev/database.env
npm run dev:migrate
npm run dev:doctor
npm run dev
```

`dev:migrate` prints an elapsed-time heartbeat every 30 seconds while the child
process runs. Initial setup applies the full migration history and can take
several minutes over a remote connection; the heartbeat indicates the process
is still running, not a completed migration or a successful result. Wait for
the command to exit, then run doctor.

`dev:doctor` performs read-only migration readiness checks. `dev:migrate` is the
explicit write step. Managed commands ignore the repository's `.env` and inherited
integration credentials, and disable boot/recovery jobs. This is a development
profile, not a replacement for OS network sandboxing; only synthetic databases
belong here. Raw `dev:server`, `start`, DB and operational commands remain separate
and use their existing environment behavior.

## Debug and stop

`npm run dev:debug` starts the same app with Node's inspector on the assigned
loopback inspector port. Attach your editor or Chrome Node inspector there.
Restart the runner after server code changes; Vite handles frontend HMR.

`npm run worktree:status` reports the managed runner's checkout and startup SHA.
`npm run worktree:stop` asks that runner to terminate its own children. It never
kills a process by port or a persisted PID. Stop before removing or moving a
checkout. State and test artifacts belong under `.tmp/`, outside the public root.

## Verification

- `npm run test:dev-workflow`: environment isolation and worktree allocation.
- `npm run dev:doctor -- --frontend`: dependency and port preflight without DB.
- `npm run build`: production compilation and domain/brand checks.
- `npm run audit:estimate-previews`: fixture-based visual and PDF checks.
- Backend or migration verification requires the configured dev database.

The Customer 360 SMS read/bell PostgreSQL suite requires a migrated private
`waves_qa_<32 hex digits>` database selected in `C360_TEST_DATABASE_URL`. From
`server/`, run `../node_modules/.bin/jest --runInBand --no-coverage
tests/customer360-workspace-postgres.test.js` with that verified QA URL. The
server CI job creates, migrates and drops its own empty database for this suite;
unset URLs deliberately skip the suite and do not count as DB verification.

A frontend build or fixture preview is not end-to-end database evidence. Record
which checks ran and explicitly state when migrations/DB flows were not run.

## Browser preview QA

`npm run qa:previews` exercises the real portal, secure appointment, service report
and completion components with fictional fixtures at desktop and mobile widths.
`npm run audit:estimate-previews` retains the estimate interaction/PDF checks.
Both verify the Vite checkout stamp before using a running server. A server from
another checkout or commit is an error; restart it from the intended worktree.

Each audit starts and stops its own Vite process when needed. To use an existing
one, set QA_BASE_URL (general previews) or ESTIMATE_PREVIEW_BASE_URL (estimates)
to its local origin. The general preview audit blocks external requests and API
fallbacks. It writes screenshots, Playwright traces and commit/scenario metadata
under .tmp/qa/previews. Traces contain only the synthetic preview session; keep
real sessions out of this harness. Open a trace with `npx playwright show-trace`
and its zip path. CI retains evidence for seven days, including failed runs.

Production and preview entry points share self-hosted fonts. Browser QA waits
for all declared families to load before captures and fails on missing fonts;
external requests remain blocked. Font files, upstream source hashes and licenses
live in `client/public/fonts/`; Inter and Roboto use the existing Fontsource
dependencies. No font download is needed during a build or QA run.

Customer app guide captures also use these standalone entries:

- `/preview-schedule-flow.html`: real reschedule picker, fictional dates and
  times, with working local search and confirmation. `?flow=reservice` shows
  the callback flow; `?scenario=collective` shows the later-visit disclosure.
- `/preview-appointment.html`: the appointment page (`?day=1` the customer's whole day, `&early=1`, `&state=cancelled`).
- `/preview-track.html`: real arrival countdown and contact action.
  `?state=scheduled`, `?state=on_property`, and `?state=complete` cover the
  other service-day states. The fixture has no coordinates and shows the
  real GPS-reconnecting message; maps and live vehicle delivery are not tested.

Both entries are excluded from the production build. Fetches for unknown APIs
or external origins return a local 404, and the tracker disables Socket.IO
transport startup in its preview document. `qa:previews` covers both widths,
the search/reset/select/confirm journey, and tracker completion links. The
confirmation text shown by the real component is simulated; no message is sent.

Browser previews are fixture-based UI evidence. They do not exercise the backend,
provider APIs or database and must not be described as full end-to-end QA.

### Admin UI checks

Start with the [UI contract](design/admin-ui-consistency-contract.md), [navigation guide](admin-sidebar-navigation.md) and [customer workspace](design/customer-360-workspace-notes.md). Run the relevant commands from the worktree root after frontend setup. Use the managed checkout and synthetic accounts. Keep live customer sessions out of the browser runs.

| Change | Command | Report and adjacent screenshots |
| --- | --- | --- |
| Any admin screen: pictures on phone and desktop, light and dark | `npm run qa:admin-shot -- "/admin/bids"` ([how](../.claude/skills/ui-verify/SKILL.md)) | `.tmp/admin-shots/<name>/` |
| Sidebar, Menu, search, pins or role visibility | `node scripts/qa/admin-navigation.cjs` | `.tmp/admin-navigation/browser/verification.json` |
| Header, action row or section sliders | `node scripts/qa/admin-header-actions.cjs` | `.tmp/admin-header-actions/report.json` |
| Shared controls, density or theme | `node scripts/qa/design-system.cjs` | `.tmp/design-system/browser/report.json` |

The navigation command also runs in the `browser-previews` CI job. A change to the menu, tabs or page names updates its expectations in the same PR.

Run the focused client checks from `client/` with `./node_modules/.bin/vitest run --maxWorkers=1 src/config/adminNavigation.test.js src/__tests__/admin-ui-standard-guard.test.js src/__tests__/admin-waves-theme-guard.test.js`.

Open `/admin/_design-system` in development to try the notes example and the microphone preview. Changes stay in the page and reset on reload. The microphone preview simulates the visual states without recording audio.

Inspect the screenshots and reports for both themes, clipped controls, page overflow, focus return, unmatched requests and browser errors. Check the changed workflow separately, including pending saves, cancellation, reload, Back/Forward and role restrictions. Browser emulation cannot verify physical device behavior or server authorization.

## Application QA with a real database

After verifying and selecting a Railway dev/preview cluster as above:

```sh
npm run qa:database
npm run dev:migrate
npm run dev:doctor
npm run qa:e2e
npm run qa:cleanup
```

`qa:database` explicitly creates an empty database named for the worktree UUID
within the selected cluster, backs up the selection to `.tmp/dev/cluster.env`,
and selects the private database. It requires database-creation privileges.
It copies no application records. Keep the preview deployment on its original
database so its background jobs cannot process QA accounts. If doctor reports
a pending legacy placeholder after the first migration batch, run `dev:migrate`
again. Never use production credentials with these commands.

`qa:e2e` first runs `npm run build` in the managed frontend environment, so
assets left by an earlier checkout cannot satisfy a run. Build failures stop
before new fixtures are seeded. Each full run pays the build cost; `qa:seed`
and `qa:cleanup` do not build. Keep source files unchanged during a run.

It then creates fictional admin, technician and customer accounts with random
credentials and future appointments. It starts its own loopback API serving the
production frontend build. Browser logins exercise password auth and captured
OTP verification; API journeys check estimate acceptance retries, rescheduling
with an unassigned overlap and 90-minute duration, signed webhook settlement
and replay, completion, and report redaction. The browser renders the customer
portal, paid receipt and completed report against that database.

This is application integration coverage with browser journeys. Twilio OTP and
message delivery, Stripe charge lookup, the saved-card PaymentIntent create, refund
create and list are simulated only in the QA process (every other Stripe SDK method throws, and each
simulated call is recorded as `kind: 'stripe'` in the private capture file);
actual auth, signature verification, settlement and database code execute.
Provider credentials are excluded and unexpected HTTP/fetch calls are blocked.
This does not verify real provider delivery, checkout or device hardware.

Each journey is one file in `scripts/qa/journeys/`; `scripts/qa/e2e.js` runs them in a fixed order.
A journey that needs a scheduler job (the visit reminder pass) runs it with `ctx.runJob(name)`, which calls a
secret-guarded route inside the QA server, never the runner process, because only the server has the provider fakes.
Screenshots, trace, server log and a commit/step report live in `.tmp/qa/e2e`.
Credentials, captured OTPs and captured text bodies are private files there; never commit or attach
them. Traces can contain short-lived synthetic session tokens. CI retains only
the report, screenshots and trace for seven days, then discards them.
`qa:seed` leaves a synthetic fixture for local inspection; `qa:cleanup` removes
only the recorded run's owned records and refuses a changed database selection.
The next E2E run also cleans its previous fixture before creating a new one.
Cleanup retains the private database/schema for future runs.

## Run migrations near the dev database

`npm run dev:migrate -- --remote` runs the same Knex command over Railway SSH
inside an existing matching dev/preview deployment. It reduces the serial
public-network round trips of fresh setup. It does not create an execution
service, deploy code, or change the app service's database selection.

Requires Railway CLI 5.49 or newer, authenticated access, an authorized SSH key,
and a successful portal deployment of the **exact committed checkout SHA**.
The checkout must be clean. Use its PR preview; a newer/older staging deployment
is refused. The execution service and Postgres must be in the same verified
nonproduction environment. Production is refused by both its environment ID
and the environment-name allowlist.

Start with `npm run dev:doctor -- --remote`. On a fresh checkout, run
`npm run worktree:setup` and install dependencies (`~/.claude/bin/npm-ci-serial`
on the owner's multi-session Mac; `npm ci` in isolated CI/single-user machines)
first using the Node version in `.nvmrc`.
Select the verified dev cluster in `.tmp/dev/database.env` as described above,
then explicitly run `npm run qa:database` to create this worktree's empty database.
Do not copy another worktree's private database selection or context file.

After selecting the dev cluster and running `qa:database`, write the service IDs
in the ignored `.tmp/dev/remote.json` (these are UUIDs from Railway):

```json
{
  "environmentId": "<dev-or-preview-environment-uuid>",
  "serviceId": "<portal-execution-service-uuid>",
  "databaseServiceId": "<postgres-service-uuid>",
  "identityFile": "<optional-path-to-your-SSH-private-key>",
  "nodePath": "<optional-absolute-path-to-matching-remote-node>"
}
```

Omit `identityFile` to use Railway's existing SSH key discovery. Omit `nodePath`
to use the service's `node`. The remote binary must match `.nvmrc`; deployment
runtimes may differ. A separately installed matching Node binary can be selected
by absolute path. Runtime installation is explicit and is not performed by this
command; a binary installed in a container's temporary directory is lost when
that deployment is replaced. The project is
fixed to this portal's Railway project. The selected database URL must use the
verified Postgres service's public TCP proxy and the private database name
created for this worktree. URL query parameters/fragments are refused; they can
override the connection target. Credentials travel on SSH stdin, not argv, and
only the migration child receives the private-network URL. Provider credentials,
background jobs and `.env` loading are excluded.

`dev:doctor -- --remote` checks local dependencies/ports, configuration, the
Railway CLI version, a clean commit with a matching running dev deployment, and
the selected database's worktree name and service endpoint. It works before any
migrations have run. Failures give the next setup step; fix that prerequisite
and rerun. Commit and push your changes, open the PR, and wait for its successful
preview before the deployment check can pass.

This mode reads Railway metadata and the selected dev database service variables.
It never connects to PostgreSQL, starts SSH, creates a database, or migrates.
A successful report means configuration was verified, not that the database is
ready. Its `nextSteps` include a deployment-scoped SSH command to check the remote
Node version, followed by the explicit migration and ordinary doctor commands.
SSH authorization and the remote runtime remain unverified until you run that
command; the migration worker enforces runtime and identity again before Knex.

```sh
npm run dev:doctor -- --remote
npm run dev:migrate -- --remote
npm run dev:doctor
npm run qa:e2e
npm run qa:cleanup
```

The command verifies deployment identity and runtime again inside the remote
process before starting Knex. A successful SSH exit alone is insufficient:
a per-invocation acknowledgment must confirm that Knex exited successfully.
Raw remote diagnostics are suppressed because they can include SQL or bindings.
On failure, check SSH access and inspect only the selected private database.
The existing migration ledger and locks remain authoritative; do not force
unlock an interrupted batch while a remote migration may still be running.
A pending legacy placeholder still needs an explicit second pass. Local
`dev:migrate` remains available without `--remote`.
