import { describe, expect, it } from "vitest";
import { lostCallRows, lostCallsHeadline } from "./teamHeadlines";

const say = (...rows) => lostCallsHeadline(rows.map(([reason, count, pct]) => ({ reason, count, pct }))).say;

describe("lostCallsHeadline", () => {
  it("names the top reason, and nobody on a tie or with too few calls", () => {
    expect(say(["pricing", 4, 67], ["no_answer", 2, 33])).toBe("Top reason for a lost call: Price objection unhandled, 67%");
    expect(say(["pricing", 3, 50], ["no_answer", 3, 50])).toBe("Why calls were lost");
    expect(say(["pricing", 1, 100])).toBe("Why calls were lost");
    expect(say()).toBe("No reasons recorded for lost calls");
  });

  it("sizes each bar by its calls and shows its share", () => {
    expect(lostCallRows([{ reason: "no_answer", count: 2, pct: 33 }])).toEqual([{ key: "no_answer", label: "No answer", amount: 2, value: "33%" }]);
    expect(lostCallRows()).toEqual([]);
  });
});
