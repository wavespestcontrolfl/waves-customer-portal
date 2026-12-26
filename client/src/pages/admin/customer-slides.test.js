import { describe, expect, it } from "vitest";
import { customerSlides } from "./customer-slides";

const bucket = (start, end, joined, left) => ({ start, end, joined, left });
const FEED = {
  unit: "month", unfinished: true, buckets: [bucket("2026-11-01", "2026-11-30", 22, 4), bucket("2026-12-01", "2026-12-26", 15, 3)],
  reasons: [{ label: "Moving away", customers: 4 }, { label: "Price", customers: 3 }],
  stayed: [{ month: "2026-07-01", joined: 20, kept: 17 }, { month: "2026-08-01", joined: 5, kept: 5 }],
};
const slidesOf = (feed) => Object.fromEntries(customerSlides({ value: { ...FEED, ...feed } }).map((slide) => [slide.name, slide]));

describe("customerSlides", () => {
  it("says how many more joined than left, and both for a tapped month", () => {
    const { "Joined and left": slide } = slidesOf();
    expect([slide.say, slide.line.map((p) => [p.name, p.value, p.soft])]).toEqual(["30 more plans joined than left", [["Nov", "22 joined, 4 left", 4], ["Dec so far", "15 joined, 3 left", 3]]]);
    const said = (joined, left) => slidesOf({ buckets: [bucket("2026-12-01", "2026-12-26", joined, left)] })["Joined and left"].say;
    expect([said(1, 3), said(2, 2), said(0, 0)]).toEqual(["2 more plans left than joined", "As many plans joined as left", "No plans joined or left yet"]);
  });

  it("names a top reason only when one stands out", () => {
    const said = (...reasons) => slidesOf({ reasons: reasons.map(([label, customers]) => ({ label, customers })) })["Why they leave"].say;
    expect(slidesOf()["Why they leave"].say).toBe("Moving away is the top reason plans end");
    expect(said(["Price", 2], ["Moving away", 2])).toBe("No one reason stands out");
    expect(said(["No reason given", 3], ["Price", 1])).toBe("75% left without a reason on file");
    expect(said()).toBe("Nobody left");
  });

  it("counts everyone who joined, so a small month does not set the headline", () => {
    const { "Still here": slide } = slidesOf();
    expect([slide.say, slide.line.map((p) => [p.name, p.text, p.value])]).toEqual(["88% are still here 90 days after joining", [["Joined in Jul", "85%", "17 of 20 still here"], ["Joined in Aug", "100%", "5 of 5 still here"]]]);
    expect(slidesOf({ stayed: [] })["Still here"].say).toBe("Nobody joined 90 days ago yet");
  });

  it("says so when it is not read yet, or cannot be", () => {
    expect(customerSlides({}).map((s) => s.state)).toEqual(["loading", "loading", "loading"]);
    expect(customerSlides({ error: new Error("x") }).map((s) => s.state)).toEqual(["unavailable", "unavailable", "unavailable"]);
  });
});
