import { describe, expect, it } from "vitest";
import { adFunnelHeadline, adReturnHeadline, adRevenueHeadline, channelHeadline, finishedJobsHeadline, linkTextHeadline, linkTextRows, openPlacesHeadline } from "./adsHeadlines";
import { agingHeadline, bankCoverageHeadline, termsHeadline } from "./moneyHeadlines";
import { campaignHeadline, quizHeadline, reactionsHeadline } from "./salesHeadlines";
import { payoutHeadline, utilizationWords, workloadHeadline } from "./teamHeadlines";

describe("ads and lead charts", () => {
  it("say how many leads became jobs, only with enough leads", () => {
    expect(adFunnelHeadline({ leads: 40, finished: 22 }).say).toBe("22 of 40 ad leads became finished jobs");
    expect(adFunnelHeadline({ leads: 5, finished: 1 }).say).toBe("Acquisition funnel");
    expect(finishedJobsHeadline({ leads: 20, completed: 4 }).say).toBe("4 of 20 leads became finished jobs");
    expect(finishedJobsHeadline({ leads: 0, completed: 0 }).say).toBe("Leads to finished jobs");
  });

  it("name the source that brings in the most, and never credit revenue with no source", () => {
    const say = (...rows) => adRevenueHeadline({ total: 1000, sources: rows.map(([source, revenue, sourceKey]) => ({ source, revenue, sourceKey })) }).say;
    expect(say(["Google Ads", 700, "google_ads"], ["Referral", 300, "referral"])).toBe("Google Ads brings in the most, 70% of revenue");
    expect(say(["Unattributed (web)", 700, "website"], ["Referral", 300, "referral"])).toBe("$700 of revenue has no known source");
    expect(say(["Google Ads", 500], ["Referral", 500])).toBe("Revenue by source");
    expect(say(["Google Ads", 1000])).toBe("Revenue by source");
  });

  it("say what a dollar of ads brought in, red when it lost money", () => {
    expect(adReturnHeadline({ adSpend: 100, roas: 6 })).toMatchObject({ say: "Every $1 of ads brought in $6", bad: false });
    expect(adReturnHeadline({ adSpend: 100, roas: 0.5 })).toMatchObject({ say: "Every $1 of ads brought in $0.50", bad: true });
    expect(adReturnHeadline({ adSpend: 0, roas: null }).say).toBe("Money in and out");
  });

  it("say how leads came in, how full Matt is and what links say", () => {
    const mix = (...rows) => channelHeadline(rows.map(([channel, leads, pctOfTotal]) => ({ channel, leads, pctOfTotal }))).say;
    expect(mix(["call", 12, 60], ["form", 8, 40])).toBe("60% of leads first came in by phone");
    expect(mix(["unknown", 12, 60], ["form", 5, 25], ["sms", 3, 15])).toBe("25% of leads first came in by web form");
    expect(mix(["call", 3, 60], ["form", 2, 40])).toBe("Channel mix");
    expect(openPlacesHeadline([{ open: 3 }, { open: 6 }]).say).toBe("Matt has 9 open places over these 2 weeks");
    expect(openPlacesHeadline([{ open: 0 }, { open: 0 }]).say).toBe("Matt is fully booked for these 2 weeks");
    expect(linkTextHeadline({ branded: 60, other: 40 }).say).toBe("Most links use our name, 60%");
    expect(linkTextHeadline({ branded: 40, other: 60 }).say).toBe("40% of links use our name");
    expect(linkTextRows({ other: 1, naked_url: 1200 })).toEqual([{ key: "naked_url", label: "Web address", amount: 1200, value: "1,200" }, { key: "other", label: "Other", amount: 1, value: "1" }]);
  });
});

describe("money charts", () => {
  it("say how late the money is", () => {
    expect(agingHeadline({ current: 10, over_90: 1200 })).toMatchObject({ say: "$1,200 is more than 90 days late", bad: true });
    expect(agingHeadline({ current: 10, days_60: 5, over_90: 0 }).say).toBe("Nothing is more than 90 days late");
    expect(agingHeadline({ current: 10 }).say).toBe("Nothing is late");
    expect(agingHeadline({ current: 10, days_30: 0.4 }).say).toBe("Nothing is more than 90 days late");
    expect(agingHeadline({ current: 10, over_90: 0.4 })).toMatchObject({ say: "Less than $1 is more than 90 days late", bad: true });
  });

  it("say which terms owe the most, and what the books are missing", () => {
    expect(termsHeadline([{ label: "Net 30", amount: 75 }, { label: "Net 60", amount: 25 }]).say).toBe("Net 30 payers owe the most, 75%");
    expect(termsHeadline([{ label: "Net 30", amount: 75 }]).say).toBe("Money owed by terms");
    expect(bankCoverageHeadline([{ unexplained: 300 }, { unexplained: 0.2 }]).say).toBe("$300 of bank spending is not in the books");
    expect(bankCoverageHeadline([{ unexplained: 0 }]).say).toBe("All bank spending is in the books");
    expect(bankCoverageHeadline([{ unexplained: 0.4 }]).say).toBe("Less than $1 of bank spending is not in the books");
  });
});

describe("newsletter and team charts", () => {
  it("say what readers did, only with enough of them", () => {
    expect(campaignHeadline({ opened: 41, delivered: 100 }).say).toBe("41% opened it");
    expect(campaignHeadline({ opened: 1, delivered: 2 }).say).toBe("Results");
    const quiz = (a, b) => quizHeadline({ question: "Which bug?", responses: a + b, answers: [{ label: "Ants", count: a }, { label: "Roaches", count: b }] });
    expect(quiz(6, 4)).toEqual({ say: "Ants got the most answers, 60%", sub: "Which bug?" });
    expect(quiz(5, 5)).toEqual({ say: "Which bug?" });
    expect(reactionsHeadline({ great: 8, total: 10 })).toEqual({ say: "80% of reactions were good", sub: "Reader reactions, 10" });
    expect(reactionsHeadline({ total: 2 })).toEqual({ say: "Reader reactions", sub: "2 so far" });
  });

  it("name the one who leads, never on a tie or alone", () => {
    expect(workloadHeadline([{ label: "Tech A", amount: 40 }, { label: "Tech B", amount: 30 }], "December").say).toBe("Tech A has the most visits, 40");
    expect(workloadHeadline([{ label: "Tech A", amount: 40 }], "December")).toEqual({ say: "Tech workload", sub: "December" });
    expect(payoutHeadline([{ label: "Tech A", amount: 4500, value: "$45.00" }, { label: "Tech B", amount: 1500, value: "$15.00" }]).say).toBe("Tech A earned the most, $45.00");
    expect([80, 69.6, 50].map(utilizationWords)).toEqual([
      "Utilization was 80% in the latest week, above the 70% target", "Utilization was 70% in the latest week, right at the 70% target", "Utilization was 50% in the latest week, below the 70% target",
    ]);
  });
});
