import { describe, expect, it } from "vitest";
import { refreshLateDraft, runningLateText } from "./lateText";

const WINDOW = "3:00\u20135:00 PM";
const lateText = (minutes, window = WINDOW) => runningLateText("Jordan", { minutes, window });

describe("the late line's text", () => {
  it("says the first name, how late, and the window missed", () => {
    expect(lateText(248)).toBe("Hi Jordan, it's Waves. We're running about 4 hours 10 minutes behind your 3:00\u20135:00 PM window. Sorry for the wait!");
  });

  it.each([[1, "5 minutes"], [42, "40 minutes"], [58, "1 hour"], [66, "1 hour 5 minutes"], [120, "2 hours"]])(
    "rounds %i minutes to %s", (minutes, words) => expect(lateText(minutes)).toContain(`about ${words} behind your`));

  it("leaves the window out when the schedule sent none", () => {
    expect(lateText(40, "")).toBe("Hi Jordan, it's Waves. We're running about 40 minutes behind. Sorry for the wait!");
  });

  it.each([null, "", "  ", "Pat & Lee", "Unit 4", "A Very Long Business Name Incorporated"])(
    "greets %j as there", (name) => expect(runningLateText(name, { minutes: 40 })).toMatch(/^Hi there, it's Waves\. /));

  it("brings an unsent late text up to date and keeps the words typed around it", () => {
    expect(refreshLateDraft(`${lateText(248)} See you soon.`, lateText(60))).toBe(`${lateText(60)} See you soon.`);
    expect(refreshLateDraft("Is the gate open?", lateText(60))).toBe("Is the gate open?");
    expect(refreshLateDraft(lateText(248), "")).toBe(lateText(248));
  });
});
