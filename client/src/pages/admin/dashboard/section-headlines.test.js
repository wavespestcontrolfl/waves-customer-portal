import { describe, expect, it } from "vitest";
import {
  attributionHead, billingHead, cityHead, cohortHead, duesHead, duesMovementHead, ebitdaHead, funnelHead, leadSourceHead, paceHead, revenueHead, secondServiceHead, serviceLineHead, techHead, workdayHead,
} from "./section-headlines";

describe("section headlines", () => {
  it("keeps the report's name as the title until it is read", () => {
    const heads = [cityHead(), serviceLineHead(null), leadSourceHead(null), attributionHead(null), funnelHead(null), ebitdaHead(null), techHead(null), duesHead(null), duesMovementHead(), cohortHead(null), billingHead(null), secondServiceHead([]), workdayHead({})];
    expect(heads.map((h) => h.title)).toEqual([
      "Revenue by city", "By service line", "Lead sources", "Marketing attribution", "Lead funnel", "EBITDA", "Tech leaderboard", "Monthly dues trend", "Monthly dues movement", "Retention by cohort", "Billing health", "How the second service came in", "Leads booked",
    ]);
  });

  it("says who leads, with the figure and the time in the gray line", () => {
    const cities = [{ city: "Other", revenue: 900 }, { city: "Bradenton", revenue: 600 }, { city: "Venice", revenue: 500 }];
    expect(cityHead({ cities, total: 2000 }, "This month")).toEqual({ title: "Bradenton brings in the most, 30% of revenue", sub: "$2,000 · This month" });
    expect(cityHead({ cities: [cities[1], { ...cities[2], revenue: 600 }], total: 1200 }).title).toBe("Revenue by city"); // a tie names nobody
    const sources = [{ name: "Google", leads: 20 }, { name: "Google", leads: 14 }, { name: "Yard sign", leads: 30 }, { name: "Unattributed", leads: 40 }];
    expect(attributionHead({ sources }).title).toBe("Google brings in the most leads, 34 of 104");
    expect(techHead([{ name: "Unassigned", unassigned: true, revenue: 900 }, { name: "Tech One", revenue: 500 }, { name: "Tech Two", revenue: 400 }]).title).toBe("Tech One brings in the most, $500");
    expect(secondServiceHead([{ label: "Phone call", count: 6 }, { label: "Website quote", count: 2 }]).title).toBe("Phone call is how most second services came in, 6 of 8");
  });

  it("names the most profitable of every channel the card lists, however few its customers", () => {
    const channels = [{ source: "Google", planCustomers: 9, profitAfterCost: 1000 }, { source: "Yard sign", planCustomers: 4, profitAfterCost: 10000 }];
    expect(leadSourceHead({ channels }).title).toBe("Yard sign makes the most profit, $10,000");
  });

  it("names no winner from a few", () => {
    const line = (label, close_rate, resolved) => ({ label, close_rate, resolved });
    expect(serviceLineHead({ lines: [line("WDO", 100, 2), line("Pest Control", 62, 40), line("Lawn Care", 50, 20)] }).title).toBe("Pest Control closes the most often, 62% of the time");
    expect(funnelHead({ totals: { leads: 9, completed: 3 } }).title).toBe("Lead funnel");
    expect(cohortHead({ cohorts: [{ size: 9, retention: [100, 90] }, { size: 30, retention: [100] }] }).title).toBe("Retention by cohort");
  });

  it("says a loss as a loss, and what is left after costs", () => {
    expect(ebitdaHead({ revenue: 1000, ebitda: -120 }).title).toBe("Costs are $120 more than revenue so far this month");
    expect(ebitdaHead({ revenue: 1000, ebitda: 200 })).toEqual({ title: "20% of revenue is left after costs so far this month", sub: undefined });
    expect(ebitdaHead({ revenue: 0, ebitda: 0 }).title).toBe("EBITDA");
  });

  it("says which way a number went", () => {
    const against = { label: "Last month to date" };
    expect(revenueHead(5, { deltas: { revenue: 4 }, against }).title).toBe("Revenue is up 4% on last month to date");
    expect(revenueHead(5, { deltas: { revenue: 0 }, against }).title).toBe("Revenue is level with last month to date");
    expect(revenueHead(5, { deltas: { revenue: -4 }, against }).title).toBe("Revenue is down 4% on last month to date");
    expect(duesHead({ avg_growth_pct: -2 }).title).toBe("Monthly dues shrink 2% a month on average");
    expect(duesMovementHead({ label: "Jun ’26", net: 75.4, degraded: true }).title).toBe("Dues are up about $75 a month in Jun ’26");
  });

  it("claims no up or down from a different number of days, or with nothing to compare", () => {
    const window = (from, to, rest) => ({ from, to, ...rest });
    const long = { period: window("2027-03-01", "2027-03-31"), against: window("2027-02-01", "2027-02-28", { label: "Last month to date" }) };
    expect(revenueHead(5000, { deltas: { revenue: 4 }, ...long }).title).toBe("Revenue is $5,000 so far this month");
    expect(revenueHead(0, null).title).toBe("Revenue is $0 so far this month");
    expect(paceHead({ deltas: { revenue: 4 }, ...long }).title).toBe("This month has run 31 days, and last month had 28");
    const even = { period: window("2027-03-01", "2027-03-20"), against: window("2027-02-01", "2027-02-20", { label: "Last month to date" }) };
    expect(revenueHead(5000, { deltas: { revenue: 4 }, ...even }).title).toBe("Revenue is up 4% on last month to date");
    expect(paceHead({ deltas: { revenue: 4, servicesCompleted: -2, newCustomers: 0 }, ...even }).title).toBe("Revenue is ahead of last month, visits are behind");
    expect(paceHead({ deltas: {}, ...even }).title).toBe("This month vs same days last month");
  });

  it("counts the leads booked, in words that fit one and none", () => {
    expect(workdayHead({ leads: 38, booked: 17 }, "This month")).toEqual({ title: "17 of 38 leads are booked", sub: "This month" });
    expect(workdayHead({ leads: 1, booked: 0 }).title).toBe("0 of 1 lead is booked");
    expect(workdayHead({ leads: 0, booked: 0 }).title).toBe("No leads came in");
  });

  it("counts everyone who joined, by who is here today", () => {
    expect(cohortHead({ cohorts: [{ size: 10, retention: [100, 80] }, { size: 30, retention: [100, 90, 60] }, { size: 30, retention: [100] }] }).title).toBe("65% of the customers who joined before this month are still active");
    expect(billingHead({ total_billable: 7, charged_this_month: 0, recurring_plans: { total: 50, autopay_chargeable: 44 } })).toEqual({ title: "88% of plans are on autopay, 44 of 50", sub: "Billing health · 7 billable · 0 charged this month" });
  });
});
