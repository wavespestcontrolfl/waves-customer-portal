'use strict';

// Moves the `live` branch (what Railway deploys) up to the newest commit on `main` whose full `tests` run passed.
// Urgent: up to `main` itself, tested or not. Run by .github/workflows/release-live.yml.
// Forward only: it never forces, so it fails rather than drop a commit that is on `live` but not on `main`.

const MINUTES = (h, m) => h * 60 + m;

/** Why a restart must wait right now, or null. Same windows as the Mac merge guard; deploys lag 5 to 20 minutes. */
function quietWindow(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const at = MINUTES(Number(parts.hour), Number(parts.minute));
  if (at >= MINUTES(3, 50) && at < MINUTES(4, 20)) return 'the 4:10 AM route planning run';
  if (parts.weekday === 'Mon' && at >= MINUTES(6, 40) && at < MINUTES(7, 15)) return 'the Monday 7:00 AM watering email';
  return null;
}

function githubApi({ repo, token, fetchImpl }) {
  return async (method, path, body) => {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
      body: body && JSON.stringify(body),
    });
    if (method === 'GET' && res.status === 404) return null;
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
}

// Exists only once every other job in the run has ended, and is skipped if any failed (.github/workflows/tests.yml).
const LAST_JOB = 'space-main-runs';

/** Did every test job in this `tests` run pass? A green run then waits 20 minutes in LAST_JOB; don't wait with it. */
async function testsPassed(run, api) {
  if (run.status === 'completed') return run.conclusion === 'success';
  const { jobs } = await api('GET', `actions/runs/${run.id}/jobs?per_page=100`);
  const last = jobs.find((job) => job.name === LAST_JOB);
  if (!last || last.status === 'completed') return false;
  return jobs.every((job) => job === last || (job.status === 'completed' && ['success', 'skipped'].includes(job.conclusion)));
}

/** The newest commit on `main` whose full tests passed, or null. A run covers everything since the last green one. */
async function newestTested(api) {
  const { workflow_runs: runs } = await api('GET', 'actions/workflows/tests.yml/runs?branch=main&event=push&per_page=100');
  for (const run of runs) {
    if (await testsPassed(run, api)) return run.head_sha;
  }
  return null;
}

/** The tested commit to release, or null. After an urgent release `live` can be past it: never move back. */
async function nextTested(api, live) {
  const sha = await newestTested(api);
  if (!sha || !live) return sha;
  return (await api('GET', `compare/${live}...${sha}`))?.status === 'ahead' ? sha : null;
}

const branchSha = async (api, branch) => (await api('GET', `git/ref/heads/${branch}`))?.object.sha;

async function release({ repo, token, urgent, now = new Date(), fetchImpl = fetch, log = console.log }) {
  const reason = urgent ? null : quietWindow(now);
  if (reason) {
    log(`Waiting: ${reason}. The next hourly run releases it.`);
    return 'waiting';
  }
  const api = githubApi({ repo, token, fetchImpl });
  const main = await branchSha(api, 'main');
  if (!main) throw new Error('could not read main');
  const live = await branchSha(api, 'live');
  if (live === main) {
    log('Nothing new to release.');
    return 'current';
  }
  const target = urgent ? main : await nextTested(api, live);
  if (!target) {
    log(`::warning::Not released: no commit on main newer than live (${live || 'none'}) has passed the full tests yet.`);
    return 'untested';
  }
  if (live) await api('PATCH', 'git/refs/heads/live', { sha: target, force: false });
  else await api('POST', 'git/refs', { ref: 'refs/heads/live', sha: target });
  log(`Released ${target} (was ${live || 'no live branch'}; main is ${main}).`);
  return 'released';
}

if (require.main === module) {
  release({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN, urgent: process.env.URGENT === 'true' })
    .catch((err) => { console.error(err.message); process.exitCode = 1; });
}

module.exports = { quietWindow, release };
