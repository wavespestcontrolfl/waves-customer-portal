import { describe, expect, it } from "vitest";
import {
  SCHEDULE_QUICK_REPLY_TEMPLATES,
  applyQuickReply,
  buildScheduleQuickReplies,
  quickReplyDraftRows,
  refreshLateDraft,
  resolveQuickReplyFirstName,
} from "./scheduleQuickReplies";

describe("scheduleQuickReplies wording & merge rules", () => {
  it("pins all 16 owner-approved verbatim texts with the customer record first name", () => {
    const chips = buildScheduleQuickReplies("Avery");
    expect(chips.map(({ label, fullText }) => [label, fullText])).toEqual([
      [
        "Running behind",
        "Hi Avery, it's Waves. We're running about 15 minutes behind. Sorry for the wait!",
      ],
      [
        "Gate locked",
        "Hi Avery, it's Waves. Your back gate is locked. If you can unlock it in the next few minutes, reply here and we'll treat the backyard before we leave.",
      ],
      [
        "Dog outside",
        "Hi Avery, it's Waves. Your dog is out in the yard. Could you bring them in for a few minutes so we can treat? Reply here when the yard is clear.",
      ],
      [
        "Garage access",
        "Hi Avery, it's Waves. We need to get into the garage for today's treatment. Could you open it for us? Reply here when it's open.",
      ],
      [
        "No one home",
        "Hi Avery, it's Waves. We're here for your inside service, but no one answered the door. Reply here if you'd like us to wait a few minutes.",
      ],
      [
        "Arrived",
        "Hi Avery, it's Waves. We just arrived for your service today.",
      ],
      [
        "Running early",
        "Hi Avery, it's Waves. We're running ahead of schedule today. Would it be okay if we stop by a little early?",
      ],
      [
        "Gate code needed",
        "Hi Avery, it's Waves. We're at your gate and need an updated code or entry to get in. Could you reply with the code?",
      ],
      [
        "Outside only",
        "Hi Avery, it's Waves. We completed your exterior treatment today. Reply here if you need us inside too and our office will set up a visit.",
      ],
      [
        "Sprinklers on",
        "Hi Avery, it's Waves. Your sprinklers are running right now. Could you pause them for a few minutes so we can treat?",
      ],
      [
        "Lawn crew here",
        "Hi Avery, it's Waves. Your lawn crew is working in the yard right now, so we'll wait a few minutes. Reply here if you'd rather we come back later.",
      ],
      [
        "Rain delay",
        "Hi Avery, it's Waves. We're watching rain in your area and may need to shift today's visit so the treatment holds up. Our office will follow up.",
      ],
      [
        "Need to reschedule",
        "Hi Avery, it's Waves. We need to adjust today's visit time. Reply here with days or times that work for you and our office will get it updated.",
      ],
      [
        "Missed you",
        "Hi Avery, it's Waves. We stopped by for your visit today and missed you, so no service was completed. Reply here and our office will set a new time.",
      ],
      [
        "Inside check-in",
        "Hi Avery, it's Waves. Are you seeing any pest activity inside that you'd like us to focus on during today's visit?",
      ],
      [
        "Tried calling",
        "Hi Avery, it's Waves. We just tried calling you about today's visit. Reply here or give us a call when you have a moment.",
      ],
    ]);
  });

  it("keeps every template single-segment GSM-7 (<=160 chars with a 12-char name), Waves-only, unsigned, and unique", () => {
    const chips = buildScheduleQuickReplies("Christopher");
    expect(SCHEDULE_QUICK_REPLY_TEMPLATES).toHaveLength(16);
    expect(new Set(SCHEDULE_QUICK_REPLY_TEMPLATES.map((t) => t.id)).size).toBe(16);
    expect(new Set(SCHEDULE_QUICK_REPLY_TEMPLATES.map((t) => t.label)).size).toBe(16);
    for (const chip of chips) {
      expect(chip.fullText).toMatch(/^[A-Za-z0-9 .,?!'":;()/-]+$/);
      expect(chip.fullText.length).toBeLessThanOrEqual(160);
      expect(chip.fullText).not.toMatch(/Waves Pest Control/i);
      expect(chip.fullText).not.toMatch(/Adam|Benetti/i);
      expect(chip.fullText).not.toMatch(/\bsafe\b|EPA|non-toxic|organic/i);
      expect(chip.fullText).toMatch(/^Hi Christopher, it's Waves\. /);
    }
  });

  it("falls back to 'there' when first name is missing, blank, or non-name junk, while preserving real multi-part names", () => {
    expect(buildScheduleQuickReplies(null)[0].fullText).toBe(
      "Hi there, it's Waves. We're running about 15 minutes behind. Sorry for the wait!",
    );
    expect(resolveQuickReplyFirstName("")).toBe("there");
    expect(resolveQuickReplyFirstName("   ")).toBe("there");
    expect(resolveQuickReplyFirstName("John & Jane")).toBe("there");
    expect(resolveQuickReplyFirstName("Suite 204")).toBe("there");
    expect(resolveQuickReplyFirstName("info@acme.com")).toBe("there");
    expect(resolveQuickReplyFirstName("ABC Property Management LLC")).toBe("there");
    expect(resolveQuickReplyFirstName("  Mary  Ann, ")).toBe("Mary Ann");
    expect(resolveQuickReplyFirstName("De'Andre")).toBe("De'Andre");
  });

  it("fills empty or whitespace-only drafts with fullText", () => {
    const chips = buildScheduleQuickReplies("Avery");
    expect(applyQuickReply("", chips[0], chips)).toBe(chips[0].fullText);
    expect(applyQuickReply("   \n  ", chips[1], chips)).toBe(chips[1].fullText);
  });

  it("swaps an untouched chip draft cleanly (including trailing space or fallback 'there' draft)", () => {
    const chips = buildScheduleQuickReplies("Avery");
    const fallbackChips = buildScheduleQuickReplies(null);
    expect(applyQuickReply(chips[0].fullText, chips[1], chips)).toBe(chips[1].fullText);
    expect(applyQuickReply(`${chips[0].fullText} `, chips[2], chips)).toBe(chips[2].fullText);
    expect(applyQuickReply(chips[1].fullText, chips[1], chips)).toBe(chips[1].fullText);
    expect(applyQuickReply(fallbackChips[0].fullText, chips[3], chips)).toBe(chips[3].fullText);
  });

  it("appends chip body without greeting on a new line for typed or edited drafts, without duplicating the same body", () => {
    const chips = buildScheduleQuickReplies("Avery");
    const afterTyped = applyQuickReply("Hi Avery, quick update:", chips[1], chips);
    expect(afterTyped).toBe(`Hi Avery, quick update:\n${chips[1].body}`);
    // Re-tapping the same chip does not duplicate its body.
    expect(applyQuickReply(afterTyped, chips[1], chips)).toBe(afterTyped);
    // Tapping a different chip appends its body on a new line.
    expect(applyQuickReply(afterTyped, chips[2], chips)).toBe(`${afterTyped}\n${chips[2].body}`);
    // Editing an untouched chip turns it into user text, so the next chip appends instead of wiping.
    const edited = `${chips[0].fullText} Traffic on US-41.`;
    expect(applyQuickReply(edited, chips[1], chips)).toBe(`${edited}\n${chips[1].body}`);
  });

  it("expands textarea rows only when quick replies are enabled and draft is long or multiline", () => {
    const chips = buildScheduleQuickReplies("Avery");
    expect(quickReplyDraftRows(null, chips[1].fullText)).toBe(2);
    expect(quickReplyDraftRows([], chips[1].fullText)).toBe(2);
    expect(quickReplyDraftRows(chips, "")).toBe(2);
    expect(quickReplyDraftRows(chips, "On my way")).toBe(2);
    expect(quickReplyDraftRows(chips, "Line 1\nLine 2")).toBe(4);
    expect(quickReplyDraftRows(chips, chips[1].fullText)).toBe(4);
  });
});

describe("the late line's Running behind text", () => {
  const lateText = (minutes, window = "3:00\u20135:00 PM") => buildScheduleQuickReplies("Jordan", { minutes, window })[0].fullText;

  it("says the schedule's own figure and window, and changes no other reply", () => {
    expect(lateText(248)).toBe("Hi Jordan, it's Waves. We're running about 4 hours 10 minutes behind your 3:00\u20135:00 PM window. Sorry for the wait!");
    expect(buildScheduleQuickReplies("Jordan", { minutes: 248, window: "" }).slice(1)).toEqual(buildScheduleQuickReplies("Jordan").slice(1));
  });

  it.each([[1, "5 minutes"], [42, "40 minutes"], [58, "1 hour"], [66, "1 hour 5 minutes"], [120, "2 hours"]])(
    "rounds %i minutes to %s", (minutes, words) => expect(lateText(minutes)).toContain(`about ${words} behind your`));

  it("leaves the window out when the schedule sent none", () => {
    expect(lateText(40, "")).toBe("Hi Jordan, it's Waves. We're running about 40 minutes behind. Sorry for the wait!");
  });

  it("brings an unsent late text up to date and keeps the words typed around it", () => {
    expect(refreshLateDraft(`${lateText(248)} See you soon.`, lateText(60))).toBe(`${lateText(60)} See you soon.`);
    expect(refreshLateDraft(buildScheduleQuickReplies("Jordan")[0].fullText, lateText(60))).toBe(lateText(60));
    expect(refreshLateDraft("Is the gate open?", lateText(60))).toBe("Is the gate open?");
    expect(refreshLateDraft(lateText(248), "")).toBe(lateText(248));
  });
});
