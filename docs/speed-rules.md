# Speed rules

Read these before you build or change anything in the portal: admin, technician or customer screens, and the server behind them (owner 2027-01-01, [decision](design/decisions/2027-01-01-six-speed-rules-for-every-build.md)).

1. **The Dec 28 limits cover customer pages too.** The frame shows at once, the last copy shows first, nothing moves, at most 3 requests sent together, at most 25 database lookups and about 0.3 seconds each ([rule 28](design/admin-ui-consistency-contract.md#phone-first-standard)).
2. **Measure before and after with a realistic amount of data, and put both numbers in the pull request.** Live has about 1,400 estimates: a test with five rows proves nothing. No speed change? Write "no speed effect" and why.
3. **Never ask for the same data twice, or look things up one row at a time.** Read the rows together (`whereIn`, a join), then match them in code.
4. **Send only what the screen shows.** Name the fields. A list does not carry what only the opened row needs.
5. **No single task may hold up everyone else for more than 0.05 seconds.** One server answers everybody, so a long calculation stops them all. Split it with `mapInTurns` or `yieldToLoop` (`server/utils/yield-to-loop.js`).
6. **Don't keep a screen waiting more than 2.5 seconds on an outside service.** After that, show what we have and fill in the rest later (`server/services/weather-forecast.js` does this).

Safety comes first: money and customer-message buttons stay locked until the data is fresh, and no check is dropped to save time.

## How they are checked

| Rule | Check |
| --- | --- |
| 1 and 3, requests | `npm run qa:e2e`, step `screens-open-with-few-requests`, in the full tests before every merge. It opens every admin screen in `client/src/App.jsx` and the main customer pages, and fails over 3 requests, on a repeated one, or when a read fails. What the admin menu asks for on every screen is not counted. |
| 3, lookups | `npm run qa:e2e`, step `lists-do-not-look-up-row-by-row`. It adds 40 made-up rows of each kind and sends every read the admin screens sent again. A read that needs over 12 more lookups than before fails. Customer pages and technician logins are not measured. |
| 4, code | `node scripts/check-screen-sizes.js`, after the client build in the full tests. It adds up the code each screen or panel loads, and fails a new one over 500 kB. |
| 1, loading | `server/tests/loading-screen-ratchet.test.js` |
| 1 and 5, live | The server log line `[admin-timing] slow request` names the lookups, the time and `longestStallMs`. Admin and technician requests only. |
| 1 and 5, weekly | The job [what got slower](claude-jobs/weekly-speed.md), each Monday. It reports to Agents, Waiting. |
| The rest | The reviewer, from `AGENTS.md` |

Test data is small, so these checks cannot show a slow answer. Rule 2 is for that.

**Older screens** over the limit are in `scripts/qa/screen-request-limits.json`, each with the number it sends today. Never raise a number or add a line. Lower it in the PR that makes the screen lighter; the step's result names the ones that can go down. A new customer page is added to `customerScreens` in the step.

**Heavier screens** are in `scripts/screen-sizes.json` with today's size, and may grow by 5 percent. The same rule: never raise a number, and lower it when the check says so. To make one lighter, load a part only when it is opened, and keep a shared helper out of a large screen's file: whoever uses the helper loads the whole screen.
