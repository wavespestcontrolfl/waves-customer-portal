import { describe, expect, it } from "vitest";
import { socialHeadline, usageHeadline, weeklyPostsHeadline } from "./teamHeadlines";

describe("team headlines follow the numbers", () => {
  it("names a platform only when it alone is the worst", () => {
    const words = (...failed) => socialHeadline(failed.map((n, i) => ({ label: ["Google", "Facebook", "Instagram"][i], failed: n, posted: 10 })));
    expect(words(4, 2, 1)).toEqual({ say: "Google has the most failed posts", sub: "Social posts by place, 7 of 37 failed", bad: true });
    expect(words(2, 2, 0).say).toBe("Some posts failed");
    expect(words(0, 3, 0).say).toBe("Facebook has all the failed posts");
    expect(words(1, 0, 0).say).toBe("Google has the only failed post");
    expect(words(0, 0, 0)).toEqual({ say: "No posts failed", sub: "Social posts by place, 30 sent" });
    expect(socialHeadline([{ label: "Google", failed: 0, posted: 0 }]).say).toBe("No posts sent yet");
  });

  it("names the place that gets the most posts, unless two tie", () => {
    const words = (a, b) => weeklyPostsHeadline({ places: [{ label: "Google", posts: a }, { label: "Facebook", posts: b }], total: 9, since: "Nov 1" });
    expect(words(9, 4)).toEqual({ say: "Google gets the most posts", sub: "Posts each week by place, 9 since Nov 1" });
    expect(words(9, 9).say).toBe("9 posts sent");
  });

  it("names the page used most", () => {
    const rows = [{ label: "Schedule", days: 28 }, { label: "Messages", days: 27 }];
    expect(usageHeadline({ rows, days: 30 })).toEqual({ say: "You open Schedule the most", sub: "Most used pages, days opened in the last 30" });
    expect(usageHeadline({ rows, days: 30, everyone: true }).say).toBe("The team opens Schedule the most");
    expect(usageHeadline({ rows: [rows[0], { label: "Leads", days: 28 }], days: 30 }).say).toBe("You open several pages equally");
  });
});
