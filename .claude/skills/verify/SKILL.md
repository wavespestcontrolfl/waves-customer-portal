---
name: verify
description: Check a portal server change by running the real app on this machine and trying to break it. Use before shipping any change to what the server does (routes, billing, texts, scheduling, permissions, jobs, gates), but not for docs or tests alone. Screens use ui-verify; a change to both uses both.
---

# Run it, then try to break it

Passing tests do not prove the change works. Run commands from the worktree root, after `npm ci`. Everything here uses made-up people, fake Stripe and fake Twilio. Never do these steps on a real customer or in production.

1. **Start.** `npm run verify:setup`, then `npm run verify:app` in the background. It is open when `.tmp/qa/e2e/hold.json` appears (about 2 minutes, mostly the screen build). That file gives the address, the log and two files:
   - `fixtureFile`: made-up logins, record IDs and links.
   - `captureFile`: every text and Stripe call the app tried to make, one per line. Two lines where one belongs is a double text or a double charge.
2. **Use the change** the way a person would: the real screen or the real route, signed in as the right role. Then read the database rows it wrote (`DATABASE_URL` in `.tmp/dev/database.env`). `scripts/qa/journeys/` shows how to sign in and call most features.
3. **Try to break it.** Do each one that can apply:
   - The same thing twice, at the same moment and again later
   - Stopped or cancelled halfway, then done again
   - Wrong person: a technician, another customer, nobody signed in
   - Missing, huge or odd input; a date across midnight Eastern
   - A visit that is cancelled, already done or already paid
   - Its switch off: `npm run verify:app -- GATE_NAME=false`
4. **Fix and repeat.** Restart after a server edit: `npm run verify:stop`, `npm run verify:setup`, `npm run verify:app -- --no-build`. Leave out `--no-build` when anything under `client/` changed.
5. **Run every journey** once the change holds: stop and set up again, then `npm run qa:e2e` (about 2 minutes). A bug you found that a journey should have caught gets a test in the same PR.
6. **Clean up.** `npm run verify:stop`.
7. **Say what you ran and what it showed**, in the PR body or your answer: each thing tried, the result, and what you could not check. If it did not start, give the error.

## What this cannot show

- **Facts from outside.** Bouncie, Google, Stripe and Twilio are fake or blocked here, so a wrong unit or field name still passes. Check the provider's own docs and one real read-only answer.
- **Live settings and data.** Prices, gates and old rows differ in production. Use a read-only look-up (`docs/claude-portal-access.md`).
- **Background jobs** are off. `runJob` in `scripts/qa/server.js` runs the ones listed there.
