import { describe, expect, it } from "vitest";
import { socialHeadline, usageHeadline } from "./teamHeadlines";

describe("team headlines follow the numbers", () => {
  it("names a platform only when it alone is the worst", () => {
    const say = (...failed) => socialHeadline(failed.map((n, i) => ({ label: ["Google", "Facebook", "Instagram"][i], failed: n, posted: 10 })));
    expect(say(4, 2, 1)).toEqual({ figure: "7", line: "of 37 posts failed, 4 on Google", bad: true });
    expect(say(1, 5, 1).line).toBe("of 37 posts failed, 5 on Facebook");
    expect(say(2, 2, 0).line).toBe("of 34 posts failed");
    expect(say(0, 3, 0).line).toBe("of 33 posts failed, all on Facebook");
    expect(say(1, 0, 0).line).toBe("of 31 posts failed, on Google");
    expect(say(0, 0, 0)).toEqual({ figure: "30", line: "posts sent, none failed" });
  });

  it("names the page used most", () => {
    const rows = [{ label: "Schedule", days: 28 }, { label: "Messages", days: 27 }];
    expect(usageHeadline({ rows, days: 30 })).toEqual({ figure: 28, line: "of 30 days you used Schedule" });
    expect(usageHeadline({ rows, days: 30, everyone: true }).line).toBe("of 30 days the team used Schedule");
    const tied = [rows[0], { label: "Leads", days: 28 }, { label: "Messages", days: 2 }];
    expect(usageHeadline({ rows: tied, days: 30 })).toEqual({ figure: 28, line: "of 30 days you used your top pages" });
    expect(usageHeadline({ rows: tied, days: 30, everyone: true }).line).toBe("of 30 days the team used its top pages");
  });
});
