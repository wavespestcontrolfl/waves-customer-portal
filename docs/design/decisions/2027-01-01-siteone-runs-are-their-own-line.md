# SiteOne runs are their own line in Margins (2027-01-01)

Owner: store runs are the SiteOne ones, "and that should be it".

- Margins has a "Store runs" card with one row, SiteOne. It opens to labor at the store, driving, the van, and one line a month.
- A run is a stop of the van within 150 meters of a SiteOne store. The time there is from the end of one trip to the start of the next. The places come from the county parcel map (`SITEONE` in `truck-stops.js`).
- The drives there and away count here only when no visit already holds them (`visit_gps_legs`). Each drive counts once.
- It uses the rates the screen already uses. No price and no labor rate changes.
- It is not spread onto services and is not in their totals.
- Nothing is guessed. A month with no GPS says "No GPS". A month with some says how many work days had none. A stop with a lost trip after it says "without a time".

Revisit if we buy from a third store, or a second van goes to the store.
