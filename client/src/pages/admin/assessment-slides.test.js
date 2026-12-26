import { describe, expect, it } from "vitest";
import { assessmentSlides } from "./assessment-slides";

const LAWN = { analyzed: 144, claimed: 88, viewed: 71, leads: 34, booked: 16 };
const NONE = { analyzed: 0, claimed: 0, viewed: 0, leads: 0, booked: 0 };
const slides = (lawn, pest = NONE) => assessmentSlides({ value: { lawn, pest } });

describe("assessmentSlides", () => {
  it("says how many photos it takes to get a booking, each step a share of the photos checked", () => {
    const [lawn, pest] = slides(LAWN);
    expect(lawn.say).toBe("1 in 9 lawn photos becomes a booking");
    expect(lawn.rows.map((r) => [r.label, r.value])).toEqual([["Photos checked", "144"], ["Unlocked", "88 (61%)"], ["Viewed", "71 (49%)"], ["Leads", "34 (24%)"], ["Booked", "16 (11%)"]]);
    expect(pest).toEqual({ name: "Pest", say: "No pest photos yet" });
    expect(slides({ ...LAWN, booked: 0 })[0].say).toBe("No lawn photo has become a booking yet");
    expect(slides({ ...LAWN, booked: 100 })[0].say).toBe("69% of lawn photos become a booking");
  });

  it("says so when it cannot be read", () => {
    expect(assessmentSlides({ error: new Error("x") }).map((s) => s.state)).toEqual(["unavailable", "unavailable"]);
  });
});
