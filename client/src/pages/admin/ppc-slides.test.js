import { describe, expect, it } from "vitest";
import { ppcSlides } from "./ppc-slides";

const week = (start, end, spend, budget) => ({ start, end, spend, budget });
const campaign = (name, spend, leads, more) => ({ key: name, name, platform: "google_ads", spend, leads, costKnown: true, ...more });
const FEED = {
  unit: "week", unfinished: false, buckets: [week("2026-12-12", "2026-12-18", 610, 750), week("2026-12-19", "2026-12-25", 690, 750)],
  campaigns: [
    campaign("Lawn Search", 1140, 19), campaign("Pest Search", 2046, 62), campaign("Tiny", 20, 2), campaign("Termite", 90, 0),
    campaign("Local Services", 900, 71, { platform: "google_lsa", costKnown: false }), campaign(null, 0, 12, { key: "google_ads", costKnown: false }),
  ],
  steps: { leads: 172, booked: 58, paid: 43 }, services: [{ name: "Pest Control", leads: 86 }, { name: "Lawn Care", leads: 34 }, { name: "Rodent", leads: 52 }],
};
const slidesOf = (feed) => Object.fromEntries(ppcSlides({ value: { ...FEED, ...feed } }).map((slide) => [slide.name, slide]));
const lines = (slide) => slide.rows.map((r) => [r.label, r.value]);

describe("ppcSlides", () => {
  it("opens each card with what it shows", () => {
    expect(Object.values(slidesOf()).map((s) => s.say)).toEqual([
      "You spent $1,300, $200 under budget", "Pest Search is the cheapest at $33 a lead", "1 in 4 ad leads becomes a paying customer", "Pest Control is half of ad leads",
    ]);
  });

  it("names the week and its budget when tapped, and says over budget too", () => {
    expect(slidesOf().Spend.line.map((p) => [p.name, p.value])).toEqual([["Dec 12 to 18", "$610 of $750"], ["Dec 19 to 25", "$690 of $750"]]);
    expect(slidesOf({ buckets: [week("2026-12-19", "2026-12-25", 800, 750)] }).Spend.say).toBe("You spent $800, $50 over budget");
  });

  it("never compares with a budget that is not known", () => {
    const { Spend: slide } = slidesOf({ buckets: [week("2026-12-12", "2026-12-18", 610, null), week("2026-12-19", "2026-12-25", 690, 750)] });
    expect([slide.say, slide.line[0].value, slide.line[0].soft, slide.legend.length]).toEqual(["You spent $1,300", "$610, budget not known", null, 2]);
    expect(slidesOf({ buckets: [week("2026-12-12", "2026-12-18", 610, null)] }).Spend.legend.map(([words]) => words)).toEqual(["Spent"]);
  });

  it("lists the cheapest first, and what has no cost per lead after them in plain words", () => {
    expect(lines(slidesOf()["Cost per lead"])).toEqual([
      ["Tiny", "$10, 2 leads"], ["Pest Search", "$33, 62 leads"], ["Lawn Search", "$60, 19 leads"],
      ["Local Services", "71 leads"], ["Google Ads, campaign not known", "12 leads"], ["Termite", "$90, no leads"],
    ]);
    expect(slidesOf({ campaigns: [campaign("Tiny", 20, 2)] })["Cost per lead"].say).toBe("Too few leads to name the cheapest");
  });

  it("shows how far the leads got, and says so when none paid", () => {
    expect(lines(slidesOf().Steps)).toEqual([["Leads", "172"], ["Booked", "58 (34%)"], ["Paid", "43 (25%)"]]);
    expect(slidesOf({ steps: { leads: 9, booked: 2, paid: 0 } }).Steps.say).toBe("No ad lead has paid yet");
    expect(slidesOf({ steps: { leads: 10, booked: 9, paid: 8 } }).Steps.say).toBe("80% of ad leads become paying customers");
  });

  it("says so when there is nothing yet, or it cannot be read", () => {
    const empty = slidesOf({ buckets: [], campaigns: [], steps: { leads: 0, booked: 0, paid: 0 }, services: [] });
    expect(Object.values(empty).map((s) => s.say)).toEqual(["Nothing spent yet", "No ad spend or leads yet", "No ad leads yet", "No ad leads yet"]);
    expect(ppcSlides({ error: new Error("x") }).every((s) => s.state === "unavailable")).toBe(true);
  });
});
