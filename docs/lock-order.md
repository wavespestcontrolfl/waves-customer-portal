# Database Lock Order

When any service, route, or sweep takes a Postgres row lock (`FOR UPDATE`, `FOR SHARE`) or an advisory lock alongside another write:

1. **Grep every other writer** taking the same row or advisory lock and list them in the PR review map.
2. **Acquire locks in the house order:**
   1. `customers` row (`FOR UPDATE` / `FOR KEY SHARE`)
   2. Advisory locks (`pay.combined`, `property-preferences`, move fence)
   3. `discounts` / `customer_discounts`
   4. `invoices`
   5. `projects`
   6. `visits` / move row
3. **Foreign-key inserts take parent locks:** An `INSERT` or `UPDATE` with a foreign key (e.g., `activity_log`, `payments`) acquires a `FOR KEY SHARE` lock on the parent `customers` row — treat it as taking the `customers` lock first.
4. **Never wait across pooled connections:** While holding a transaction lock, never wait on a lock held by another pooled connection or separate transaction (Postgres cannot detect cross-connection deadlocks across separate app transactions). Acquire the lock first, or use `NOWAIT` and return a retryable `409`.
