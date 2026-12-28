import { describe, expect, it } from "vitest";
import { closeRateHeadline, discountsHeadline, leaderHeadline } from "./salesHeadlines";

describe("sales headlines follow the numbers", () => {
  it("names a leader only when one is clear, and a close rate only from enough visits", () => {
    const rate = (label, amount, showed) => ({ label, amount, showed });
    expect(leaderHeadline([{ label: "Price", amount: 5 }, { label: "DIY", amount: 1 }], "Lost by reason").say).toBe("Price leads");
    expect(leaderHeadline([{ label: "Price", amount: 5 }, { label: "DIY", amount: 5 }, { label: "Other", amount: 1 }], "Lost by reason").say).toBe("Price and DIY tie");
    expect(leaderHeadline(["Price", "DIY", "Other"].map((label) => ({ label, amount: 2 })), "Lost by reason").say).toBe("No clear leader");
    expect(closeRateHeadline([rate("Referral", 78, 9), rate("Google Ads", 42, 12), rate("Yard sign", 100, 1)], "x").say).toBe("Referral closes best");
    expect(closeRateHeadline([rate("Referral", 78, 9), rate("Yard sign", 100, 1)], "x").say).toBe("Too few visits to compare");
  });

  it("sizes the top discount against the total", () => {
    const rows = (a, b) => [{ name: "Silver", given: a }, { name: "Senior", given: b }];
    expect(discountsHeadline({ rows: rows(4260, 1525), total: 7850 })).toEqual({ say: "Silver is over half of discounts", sub: "Discounts by name, $7,850 given" });
    expect(discountsHeadline({ rows: rows(400, 350), total: 1000 }).say).toBe("Silver costs the most");
    expect(discountsHeadline({ rows: rows(400, 400), total: 1000 }).say).toBe("No one discount leads");
    expect(discountsHeadline({ rows: [], total: 0 }).say).toBe("No discounts given yet");
  });
});
