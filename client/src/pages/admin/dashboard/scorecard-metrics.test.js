import { describe, expect, it } from "vitest";
import {
  MIN_CONFIDENT_N,
  churnParetoVerdict,
  agingVerdict,
  captureVerdict,
  confidenceTier,
  funnelVerdict,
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

describe("small-sample verdicts stay neutral (visible, not tooltip'd)", () => {
  it("captureVerdict refuses a close-rate judgement off <5 decided estimates", () => {
    const v = captureVerdict({ captureRate: 100, captured: 500, missed: 0, wonCount: 2, lostCount: 1 });
    expect(v.tone).toBe("neutral");
    expect(v.sampleN).toBe(3);
    expect(v.action).toContain("Too few");
  });

  it("funnelVerdict refuses tuning advice off a tiny batch", () => {
    const v = funnelVerdict({ funnel: { sent: 2, viewed: 2, accepted: 2 }, rates: { view_rate: 100, close_rate: 100 } });
    expect(v.tone).toBe("neutral");
    expect(v.sampleN).toBe(2);
  });

  it("but judges normally at n>=5", () => {
    const v = captureVerdict({ captureRate: 80, captured: 4000, missed: 1000, wonCount: 4, lostCount: 2 });
    expect(v.tone).toBe("good");
  });

  it("funnelVerdict names still-open estimates as the follow-up action", () => {
    const v = funnelVerdict({
      funnel: { sent: 8, viewed: 7, accepted: 4, declined: 1, pending: 3 },
      rates: { view_rate: 88, close_rate: 50 },
    });
    expect(v.tone).toBe("good");
    expect(v.action).toContain("3 estimates still open");
  });
});

describe("remaining card verdicts", () => {
  it("agingVerdict: 90+ buckets dominate the action", () => {
    const v = agingVerdict({
      aging: { current: 500, days_30: 200, days_90: 0, over_90: 400 },
      total_outstanding: 1100,
      total_overdue: 600,
    });
    expect(v.tone).toBe("bad");
    expect(v.action).toContain("$400");
  });

  it("all return null on empty payloads", () => {
    expect(agingVerdict({ aging: {} })).toBeNull();
    expect(captureVerdict(null)).toBeNull();
    expect(funnelVerdict({ funnel: { sent: 0 } })).toBeNull();
  });
});

describe("churnParetoVerdict", () => {
  const data = (over = {}) => ({
    reasons: [
      { code: "price", label: "Price", customers: 4, mrr: 380, mrrShare: 54.3, cumulativePct: 54.3 },
      { code: "moving", label: "Moving away", customers: 2, mrr: 200, mrrShare: 28.6, cumulativePct: 82.9 },
      { code: "unclassified", label: "Unclassified", customers: 1, mrr: 120, mrrShare: 17.1, cumulativePct: 100 },
    ],
    totals: { customers: 7, mrr: 700 },
    unclassifiedShare: 14.3,
    ...over,
  });

  it("names the top classified reason and maps it to its lever", () => {
    const v = churnParetoVerdict(data());
    expect(v.happened).toContain("price leads");
    expect(v.action).toContain("win/loss pricing");
    expect(v.tone).toBe("warn");
  });

  it("a mostly-unclassified window says so instead of pretending to know", () => {
    const v = churnParetoVerdict(data({ unclassifiedShare: 71.4 }));
    expect(v.tone).toBe("neutral");
    expect(v.action).toContain("backfill");
  });

  it("small samples refuse reorganization advice", () => {
    const v = churnParetoVerdict(data({ totals: { customers: 3, mrr: 300 }, unclassifiedShare: 0 }));
    expect(v.tone).toBe("neutral");
    expect(v.action).toContain("trend");
  });

  it("null on empty windows", () => {
    expect(churnParetoVerdict({ totals: { customers: 0, mrr: 0 } })).toBeNull();
    expect(churnParetoVerdict(null)).toBeNull();
  });
});
