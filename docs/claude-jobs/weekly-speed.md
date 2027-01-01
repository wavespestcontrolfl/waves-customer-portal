# Weekly: what got slower

Adam, 2027-01-01, on the portal speed list ("a weekly list of what got slower"): "Okay, go."

Read only. Change no code, record or setting, and open no pull request.

1. In the `waves-customer-portal` Railway project, use the Railway tools' query (`railql-query`), on `production`. Run each search twice with `stepSeconds` 0: the last 7 full days, and the 7 days before. If this session has no Railway tools, report only that and set needs_you true.
   - How often each staff request was slow: `logs{service=waves-customer-portal "[admin-timing] slow request"} rollup count by top 40 @route`
   - How long those took: `logs{service=waves-customer-portal "[admin-timing] slow request"} rollup histogram(@totalMs) by top 40 @route | p75`
   - Customer pages: `http{service=waves-customer-portal path=/api/* -path=/api/admin/* -path=/api/webhooks/* -path=/api/public/newsletter/* http_status<400} rollup histogram(total_duration) by top 40 path | p75`
2. A request got slower when it was slow at least 20 times this week and took 30 percent longer than the week before, or was slow twice as often. Compare with all traffic first (`http{service=waves-customer-portal} rollup count`): twice the visitors makes twice the slow requests and is not a slowdown. The logs keep about two weeks. If the week before is missing days, say so and compare per day.
3. For each one, up to five: find the merge that did it in `git log origin/main` for its route and services, and say whether it is likely or proven. A customer path with an id or a token in it stays out of the report.
4. Run `npm run build` in `client/`, then `node scripts/check-screen-sizes.js` from the repository's folder, and read which screens grew or got lighter.

Report in plain words for Adam: what got slower, from how long to how long, and the cause; then the one thing most worth fixing. If nothing got slower, say so in one line. Set needs_you true only when something took twice as long as the week before, and ask whether to fix it.
