import { describe, expect, it } from "vitest";
import {
  MIN_CONFIDENT_N,
  leadFunnelVerdict,
  mrrBridgeVerdict,
  confidenceTier,
  ebitdaVerdict,
} from "./scorecard-metrics";

describe("confidenceTier", () => {
  it("tiers sample sizes: none / low (<5) / ok (>=5)", () => {
    expect(confidenceTier(null).tier).toBe("none");
    expect(confidenceTier(0).tier).toBe("none");
    expect(confidenceTier(1)).toEqual({ tier: "low", label: "Low sample · n=1" });
    expect(confidenceTier(4).tier).toBe("low");
    expect(confidenceTier(MIN_CONFIDENT_N).tier).toBe("ok");
    expect(confidenceTier(50).label).toBeNull();
  });

  it("low-tier labels are render-ready (visible badge, not tooltip copy)", () => {
    expect(confidenceTier(3).label).toBe("Low sample · n=3");
  });
});

describe("ebitdaVerdict", () => {
  const bridge = (over = {}) => ({
    rows: [],
    revenue: 20000,
    cogs: 9000,
    grossProfit: 11000,
    marketing: { total: 2100 },
    contribution: 8900,
    contributionMarginPct: 44.5,
    overhead: { total: 2600 },
    overheadEntered: true,
    ebitda: 6300,
    ebitdaMarginPct: 31.5,
    uncostedRevenue: 0,
    ...over,
  });

  it("healthy month: states the revenue→EBITDA path", () => {
    const v = ebitdaVerdict(bridge());
    expect(v.happened).toContain("$20,000");
    expect(v.happened).toContain("$6,300");
    expect(v.happened).toContain("31.5%");
    expect(v.tone).toBe("good");
  });

  it("unentered overhead stops at contribution and points at Settings", () => {
    const v = ebitdaVerdict(bridge({ overheadEntered: false, overhead: null, ebitda: null, ebitdaMarginPct: null }));
    expect(v.happened).toContain("contribution");
    expect(v.action).toContain("operating costs");
    expect(v.tone).toBe("neutral");
  });

  it("operating loss names the biggest cost block", () => {
    const v = ebitdaVerdict(bridge({ ebitda: -1200, ebitdaMarginPct: -6, cogs: 15000 }));
    expect(v.tone).toBe("bad");
    expect(v.action).toContain("COGS");
  });

  it("thin margin (<10%) warns before recommending more spend", () => {
    const v = ebitdaVerdict(bridge({ ebitda: 1500, ebitdaMarginPct: 7.5 }));
    expect(v.tone).toBe("warn");
  });

  it("surfaces uncosted revenue as a visible caveat only when material (>5%)", () => {
    expect(ebitdaVerdict(bridge({ uncostedRevenue: 5000 })).caveat).toContain("$5,000");
    expect(ebitdaVerdict(bridge({ uncostedRevenue: 100 })).caveat).toBeNull();
  });

  it("null on missing payload", () => {
    expect(ebitdaVerdict(null)).toBeNull();
    expect(ebitdaVerdict({})).toBeNull();
  });
});

describe("mrrBridgeVerdict", () => {
  const month = (over = {}) => ({
    month: "2026-07-01",
    label: "Jul \u201926",
    degraded: false,
    inProgress: false,
    startMrr: 9804.69,
    endMrr: 9749.69,
    net: -55,
    new: { mrr: 0, count: 0 },
    reactivated: { mrr: 0, count: 0 },
    expansion: { mrr: 0, count: 0 },
    contraction: { mrr: 0, count: 0 },
    churned: { mrr: 55, count: 1 },
    ...over,
  });

  it("churn-led loss points at the at-risk list", () => {
    const v = mrrBridgeVerdict(month());
    expect(v.tone).toBe("bad");
    expect(v.action).toContain("at-risk");
    expect(v.happened).toContain("$9,805");
  });

  it("downgrade-led loss points at the contracted accounts", () => {
    const v = mrrBridgeVerdict(month({ churned: { mrr: 10, count: 1 }, contraction: { mrr: 45, count: 2 }, net: -55 }));
    expect(v.tone).toBe("bad");
    expect(v.action).toContain("contracted accounts");
  });

  it("degraded months get directional facts, never recommendations", () => {
    const v = mrrBridgeVerdict(month({ degraded: true, startMrr: null, endMrr: null, new: { mrr: 120, count: 2 }, churned: { mrr: 45, count: 1 }, net: 75 }));
    expect(v.tone).toBe("neutral");
    expect(v.happened).toContain("approximate");
    expect(v.action).toContain("directional");
  });

  it("empty degraded month returns null (card shows its own note)", () => {
    expect(mrrBridgeVerdict(month({ degraded: true, new: { mrr: 0, count: 0 }, churned: { mrr: 0, count: 0 }, net: 0 }))).toBeNull();
  });

  it("flat exact month is neutral", () => {
    const v = mrrBridgeVerdict(month({ churned: { mrr: 0, count: 0 }, net: 0, endMrr: 9804.69 }));
    expect(v.tone).toBe("neutral");
    expect(v.happened).toContain("held flat");
  });
});

describe("leadFunnelVerdict", () => {
  const data = (totals, stagesPresent) => ({ totals, stagesPresent, sources: [], paid: {}, organic: {} });
  const ALL = { contacted: true, estimate: true, booked: true };

  it("names the widest RECORDED stage drop-off as the action", () => {
    const v = leadFunnelVerdict(data({ leads: 20, contacted: 18, estimate: 9, booked: 7, completed: 5, bookRate: 35, completeRate: 25 }, ALL));
    expect(v.action).toContain("contacted → estimate");
    expect(v.tone).toBe("warn");
  });

  it("lead→won-only reality gets a won-rate verdict, never advice about unrecorded stages", () => {
    const v = leadFunnelVerdict(data(
      { leads: 20, contacted: 6, estimate: 6, booked: 6, completed: 6, lost: 2, bookRate: 30, completeRate: 30 },
      { contacted: false, estimate: false, booked: false },
    ));
    expect(v.happened).toContain("20 attributed leads → 6 won");
    expect(v.happened).not.toContain("contacted");
    expect(v.action).not.toContain("first-response");
    expect(v.tone).toBe("warn");
  });

  it("small samples refuse channel judgements", () => {
    const v = leadFunnelVerdict(data({ leads: 3, contacted: 3, estimate: 3, booked: 3, completed: 2, bookRate: 100, completeRate: 67 }, ALL));
    expect(v.tone).toBe("neutral");
    expect(v.sampleN).toBe(3);
  });

  it("null on empty periods", () => {
    expect(leadFunnelVerdict(data({ leads: 0 }))).toBeNull();
    expect(leadFunnelVerdict(null)).toBeNull();
  });
});
