// admin-ui-standard: v1
// The Overview's strip for today, and how its cards write numbers. Pure: no React, no fetches.
import { isETToday } from "../../../lib/timezone";
import { MISSING_SUB } from "./owner-scorecard";

const DASH = "—";
export const FEW_OLD_PLANS = 5; // plans a year old before the share still coming in means anything
export const money = (n) => `${n < 0 ? "−" : ""}$${Math.round(Math.abs(n)).toLocaleString("en-US")}`;
export const signedMoney = (n) => (Math.round(n) > 0 ? `+${money(n)}` : money(n));
export const percent = (n) => `${n < 0 ? "−" : ""}${Math.abs(n)}%`;

// A slide with nothing to draw says why, never a zero. The Overview leaves out all but one still loading (`readable`).
export function blankSlide(name, feed, error) {
  let state = feed == null ? "loading" : "none";
  if (error) state = "unavailable";
  return { name, say: MISSING_SUB[state], state };
}

// A slide with nothing in it is left out, and so is one whose read failed: the red line above the cards already says so.
export const readable = (slide) => slide.state !== "unavailable" && slide.state !== "none";

// What each technician has earned today and how far along the stops are. A feed that could not be read is a dash, never a
// zero. So is a count kept from an earlier day, when a refresh failed past midnight.
const ifToday = (feed) => (isETToday(feed?.date) ? feed : null);
export function buildToday({ opsMetrics, today }) {
  const route = ifToday(opsMetrics?.routeDays?.today);
  const day = ifToday(today);
  return {
    perTech: route ? money(route.perRouteDay ?? 0) : DASH,
    stops: day && { done: day.completed ?? 0, total: day.total },
  };
}
