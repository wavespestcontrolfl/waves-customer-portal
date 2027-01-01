# 2026-12-31 — Claude's portal keys have no end date

**Decision:** A key made or renewed in Settings > Account > Access has no end date, and the keys in use keep working without being pasted again (owner 2026-12-31). The card says "No end date" where the day was. This changes [one key for each place](2026-12-30-one-claude-key-for-each-place.md), where each key ended after 30 days.

**Context:** The owner said: "I don't want to do an expiration on the key itself. I don't think we need to have this." He was told that a leaked key can text customers, move money and delete with no second step until he stops it. He answered: "Yes. Let's do a no end date."

**Reasoning:** A key that ends every 30 days has to be pasted again in each place that saves it. What stops one at once stays: deleting it, renewing it, turning Claude off, a password change, a deactivated account and the staff sign-in rules. "Last used" stays on the card, so a key nobody should be using can be seen.

- The row decides, read again on every request. A key in use says 30 days inside itself and that cannot be changed from here, so that day is passed over only for a key from this card, only when it is the newest under its name and its row has no end date.
- A key that had already run out stays dead.
- Staff sign-ins and keys from `ops/agents/mint-mcp-admin-key.js` keep their end.

**Revisit if:** a key leaks, or someone other than the owner holds one.
