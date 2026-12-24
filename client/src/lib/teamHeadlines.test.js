import { describe, expect, it } from "vitest";
import { agentsTitle, socialTitle, usageTitle } from "./teamHeadlines";

describe("chart titles follow the numbers", () => {
  it("names a platform only when it alone is the worst", () => {
    const rows = (...failed) => failed.map((n, i) => ({ label: ["Google", "Facebook", "Instagram"][i], failed: n }));
    expect(socialTitle(rows(4, 2, 1))).toBe("Google has 4 of our 7 failed posts");
    expect(socialTitle(rows(1, 5, 1))).toBe("Facebook has 5 of our 7 failed posts");
    expect(socialTitle(rows(2, 2, 0))).toBe("4 social posts failed");
    expect(socialTitle(rows(0, 3, 0))).toBe("Facebook has all 3 failed posts");
    expect(socialTitle(rows(1, 0, 0))).toBe("Google has our only failed post");
    expect(socialTitle(rows(0, 0, 0))).toBe("No social posts failed");
  });

  it("ignores an agent with too few calls to judge", () => {
    const content = { label: "Content", calls: 410, cost: 22, perCall: 0.054, errorPct: 6 };
    const phone = { label: "Phone", calls: 1840, cost: 41, perCall: 0.022, errorPct: 2 };
    expect(agentsTitle({ costed: true, rows: [content, phone] })).toBe("Content costs the most per call and has the highest error rate");
    expect(agentsTitle({ costed: false, rows: [content, phone] })).toBe("Content has the highest error rate, 6% of its calls");
    expect(agentsTitle({ costed: true, rows: [{ ...content, calls: 3 }, phone] })).toBe("AI agents handled 1,843 calls for $63");
  });

  it("says nothing about cost while some calls have no price", () => {
    const content = { label: "Content", calls: 410, cost: 22, perCall: 0.054, errorPct: 6 };
    const phone = { label: "Phone", calls: 1840, cost: null, perCall: null, errorPct: 2 };
    expect(agentsTitle({ costed: true, rows: [content, phone] })).toBe("Content has the highest error rate, 6% of its calls");
    expect(agentsTitle({ costed: true, rows: [{ ...content, errorPct: 1 }, phone] })).toBe("AI agents handled 2,250 calls");
  });

  it("names the page used most", () => {
    const rows = [{ label: "Schedule", days: 28 }, { label: "Messages", days: 27 }];
    expect(usageTitle({ rows, days: 30 })).toBe("You used Schedule on 28 of the last 30 days");
    expect(usageTitle({ rows, days: 30, everyone: true })).toBe("The team used Schedule on 28 of the last 30 days");
    expect(usageTitle({ rows: [rows[0], { label: "Leads", days: 28 }], days: 30 })).toBe("Pages you opened in the last 30 days");
  });
});
