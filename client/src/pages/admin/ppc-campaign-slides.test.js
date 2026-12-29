import { expect, it } from "vitest";
import { campaignSlides } from "./ppc-campaign-slides";

const EACH = {
  buckets: [{ start: "2026-12-12", end: "2026-12-18", spend: 22, budget: 35 }, { start: "2026-12-19", end: "2026-12-25", spend: 26, budget: 35 }],
  known: true, spend: 48, collected: 120, shown: 160, clicks: 32, leads: 4, booked: 2,
  sold: [{ name: "Pest plan", recurring: true, customers: 2 }, { name: "Termite bond", recurring: true, customers: 1 }, { name: "Lawn one-time", recurring: false, customers: 1 }],
  missed: { shown: 0.6, budget: 0.1, rank: 0.3 },
  searches: [{ term: "Your own name", spend: 30, clicks: 9, own: true }, { term: "pest control venice", spend: 8, clicks: 1 }, { term: "All other searches", spend: 2, clicks: 3, rest: true }],
  google: { total: 4, charged: 3, calls: 3, messages: 1, bookings: 0 },
};
const slides = (more, platform = "google_ads") => Object.fromEntries(
  campaignSlides({ unit: "week", unfinished: false, buckets: EACH.buckets, each: { c: { ...EACH, ...more } } }, { id: "c", platform }).map((s) => [s.name, s]),
);
const says = (name, more, platform) => slides(more, platform)[name].say;
const lines = (slide) => slide.rows.map((r) => [r.label, r.value]);

it("opens each chart with its point, and gives each kind of ad its own tabs", () => {
  expect(Object.entries(slides()).map(([name, s]) => [name, s.say])).toEqual([
    ["Spend", "You used 69% of your budget, $48 of $70"], ["Clicks", "1 in 5 times your ad showed, someone clicked"],
    ["Searches", "In the last 30 days, 75% of search money went to your own name"], ["Missed", "Your ad missed 40% of searches, mostly because of ranking"],
    ["Sold", "3 of 4 ad customers bought recurring service"], ["Money", "Each $1 spent brought in $2.50"],
  ]);
  expect(Object.keys(slides({}, "google_lsa"))).toEqual(["Spend", "Leads", "Sold", "Money"]);
  const { searches, missed, ...display } = EACH;
  const feed = { unit: "week", unfinished: false, buckets: [], each: { c: display } };
  expect([searches, missed].every(Boolean) && campaignSlides(feed, { id: "c", platform: "google_ads" }).map((s) => s.name)).toEqual(["Spend", "Clicks", "Sold", "Money"]);
  expect(campaignSlides(undefined, { id: "c" })).toBeNull();
});

it("never says a share of a budget that is not known", () => {
  expect(says("Spend", { buckets: [{ ...EACH.buckets[0], budget: null }, EACH.buckets[1]] })).toBe("You spent $48");
});

it("names the search that cost the most when it is not mostly the company's own name", () => {
  const list = [{ term: "Your own name", spend: 2, clicks: 1, own: true }, { term: "pest control venice", spend: 8, clicks: 1 }];
  expect(says("Searches", { searches: list })).toBe('In the last 30 days, "pest control venice" cost the most, $8');
  expect(lines(slides({ searches: list }).Searches)).toEqual([["Your own name", "$2, 1 click"], ["pest control venice", "$8, 1 click"]]);
  expect(says("Searches", { searches: [] })).toBe("No searches cost you money in the last 30 days");
  expect(says("Searches", { searches: [{ term: "All other searches", spend: 2, clicks: 3, rest: true }] })).not.toContain("own name");
});

it("gives no return on spend that Google mixes with other ads, and no old searches", () => {
  expect(says("Money", { known: false }, "google_lsa")).toBe("$120 collected");
  expect(slides({ searches: null }).Searches).toEqual({ name: "Searches", say: "The searches from Google are out of date" });
});

it("shows what Local Services charged for", () => {
  const { Leads } = slides({}, "google_lsa");
  expect([Leads.say, Leads.note]).toEqual(["Google charged you for 3 of 4 leads", "3 calls, 1 message"]);
  expect(lines(Leads)).toEqual([["Leads", "4"], ["Charged", "3"], ["Booked", "2"]]);
  expect(says("Leads", { google: null }, "google_lsa")).toBe("Google's leads could not be told apart by campaign");
});

it("says so when there is nothing yet, never a made-up number", () => {
  const none = { shown: 0, clicks: 0, missed: null, sold: [], collected: 0 };
  expect(["Clicks", "Missed", "Sold", "Money"].map((name) => says(name, none))).toEqual([
    "Your ad has not shown in this time", "Google has not said how often your ad was missed", "No one from this ad has bought yet", "Nothing collected yet from $48 in ads",
  ]);
  expect(says("Money", { spend: 0, collected: 0 })).toBe("Nothing spent or collected yet");
  expect(says("Clicks", { clicks: 0 })).toBe("Your ad showed 160 times and nobody clicked");
  expect(says("Missed", { missed: { shown: 1, budget: 0, rank: 0 } })).toBe("Your ad showed on every search it could");
  expect(says("Sold", { sold: [EACH.sold[1]] })).toBe("Your one ad customer bought recurring service");
  expect(says("Sold", { sold: [{ ...EACH.sold[2], customers: 2 }] })).toBe("All 2 ad customers bought one-time work");
});
