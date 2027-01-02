# Tests that fail by chance

A scheduled task runs once a week. It finds the tests that failed by chance in CI and fixes the cause of each one.

## Find them

`node scripts/ci-flakes.js` reads the last 8 days (give a number for more). It counts a failure as chance in two cases: the same commit passed on another try, or a test failed on `main` but not in the `main` runs before and after it. In a [batch](merge-lock.md) it looks at the PR commits inside, which passed in another batch. Check failures on `main` and in batches yourself, because a quick repair of a real break on `main` looks the same.

Read the whole failure with `gh api repos/wavespestcontrolfl/waves-customer-portal/actions/jobs/<job id>/logs`. Then see whether a merge after that date already fixed it.

## Try new random cases

The property tests check a rule on made-up cases. Pull requests always get the same 100, so nobody's change turns red on a new one. Once a week, on the latest `main`, run:

```
node scripts/random-cases.js
```

It takes a new seed and 3,000 cases for each rule, with no database (about 15 seconds).

- No output and exit 0: every rule held. Leave it out of the report.
- Exit 1: a rule broke. It prints the seed, the smallest case and the command that repeats it. Put the seed and the case in the report. Decide from the code and the owner's rulings whether the app or the rule is wrong, and fix that one. Add the case as an ordinary test, so pull requests check it too.
- Exit 2: the run proves nothing. Find out why it did not run.

## Look ahead

A test with a fixed date can pass for months and then fail every pull request on one morning. Run the tests with the clock five weeks ahead (`apt-get install -y faketime`), and fix what fails only there:

```
export FAKETIME_DONT_FAKE_MONOTONIC=1
cd server && faketime -f +35d npx jest --ci --silent --filter=./tests/helpers/unit-test-filter.js
cd client && faketime -f +35d npx vitest run
```

Two files fail there only because of `faketime`: `agent-fresh-check.test.js` (the files it writes keep the real date) and `patient-fetch.test.js` (its Python helper closes the port early). Both pass on the real clock.

In December and January, run them at January 1 too: "60 days ago" is last year then, and a yearly total does not count it.

Database suites need Postgres on the same clock: start a spare one under `faketime` with the same offset. Its time limits do not fire there, so a test that waits for one fails falsely.

## Fix the cause

1. Say why it failed, from the log and the code. Make it fail on purpose first (the hour, the slow machine, the unlucky number). Then fix it and show that it passes.
2. Look for the same mistake in the other tests and fix them all.
3. Sometimes the test is right and the app has the race. Fix the app.
4. Never skip a test, run it again until it passes, or only raise a limit. Never loosen what it checks.
5. If you cannot find the cause, say so and give the job number. Do not guess.

## The usual causes

| What happens | What to do |
| --- | --- |
| A random ID, hash or time holds the digits the test says must not appear | `withoutIds()` in `server/tests/helpers/without-ids.js` |
| A made-up phone number belongs to another test's customer | `testPhone()` in `server/tests/helpers/test-phone.js` (`test-phone.test.js` stops new random ones) |
| The test passes by day and fails in the evening, at midnight, at a month's end, or from some date on | Hold the clock at a fixed time, or work out both sides from the same Eastern date. In CI, no suite starts in the last five minutes of the Florida day (`clear-of-midnight.js`) |
| A speed limit fails on a busy machine | `expectCpuUnder()` in `server/tests/helpers/cpu-cost.js` measures the work, not the wait |
| A loop that waits gives up after a second or two | Give it 10 seconds. It stops as soon as the thing happens. If the app has its own time limit that would do the same thing by then, switch that off in the test |
| A fixed sleep is too short | Wait for the thing itself (a row, a call, or for a lock `pg_blocking_pids`), or stop the clock and move it |
| A check runs one render too early | `findBy` or `waitFor`, and wait for a button to be enabled before the click |
| All tests pass and the job is red | Work was still running when a file ended. `no-internet.js`, `finish-background-work.js` and `client/src/test-setup.js` stop most of it. A timer marked `unref` stops with its file (`stops-timers-environment.js`). A visit's cost calculation is always waited for (`finish-background-work.test.js` stops a file from switching that off), and so is an alert's phone banner. For anything else, fake the service that started it |
| A page answers first and then writes a row or sends an alert, and the next step of the test counts or deletes too early | Keep the promise of that later work (spy on the function that does it) and wait for it; in a browser journey, wait for the row |
| The server remembers an answer for a while and works it out again between two measurements | Ask twice in a row and count the second |
| A row or lock from another test, or from Postgres' own cleaning, is in the way | Read only the rows the test made. Wait for the lock to be held, not for time to pass |

A pull request that breaks after another one merged is not chance. Leave it out.
