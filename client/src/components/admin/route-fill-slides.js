// admin-ui-standard: v1
// The two charts of the Routes tab in PPC, from GET /admin/ads/route-fill. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../dashboard/chartPrimitives";
import { pct, row } from "../dashboard/slide-parts";
import { blankSlide, money } from "../../pages/admin/dashboard/key-numbers";

const PLATFORMS = [["google_ads", "Google Ads"], ["google_lsa", "Google LSA"], ["facebook", "Meta"]];
const stops = (n) => `${n} stop${n === 1 ? "" : "s"}`;

// Sunday is not staffed, so its openings are not in these.
function openings({ openStops, bookedStops, staffedCapacity }) {
  return {
    name: "Openings", whole: staffedCapacity,
    say: openStops ? `${stops(openStops)} ${openStops === 1 ? "is" : "are"} open in the next 14 days` : "No stops are open in the next 14 days",
    rows: [row("booked", "Booked", bookedStops, CHART_BAR, stops(bookedStops)), row("open", "Open", openStops, CHART_BAR_SOFT, stops(openStops))],
  };
}

// While a platform's spend is late, what we have is the least it can be.
function spend({ monthSpend, capDollars, isFloor, tripped, byPlatform = {} }) {
  const rows = PLATFORMS.filter(([key]) => byPlatform[key] > 0).map(([key, label], i) => row(key, label, byPlatform[key], i ? CHART_BAR_SOFT : CHART_BAR, money(byPlatform[key])));
  return {
    name: "Spend", whole: capDollars, tone: tripped ? "bad" : undefined, rows,
    say: `Ads used ${isFloor ? "at least " : ""}${pct(monthSpend, capDollars)}% of this month's ${money(capDollars)} cap`,
  };
}

/** Openings only while the crews share one pool. Spend that could not be read says so. */
export function routeFillSlides({ capacityPool, portfolio }) {
  const known = portfolio?.monthSpend != null && portfolio.capDollars > 0;
  return [...(capacityPool?.sharedPool ? [openings(capacityPool)] : []), known ? spend(portfolio) : blankSlide("Spend", portfolio, true)];
}
