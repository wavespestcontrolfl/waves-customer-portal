import { describe, expect, it } from "vitest";
import {
  SCHEDULE_QUICK_REPLY_TEMPLATES,
  applyQuickReply,
  buildScheduleQuickReplies,
  quickReplyDraftRows,
  resolveQuickReplyFirstName,
} from "./scheduleQuickReplies";

describe("scheduleQuickReplies wording & merge rules", () => {
  it("pins all 5 owner-approved verbatim texts with the customer record first name", () => {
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
    ]);
  });

  it("uses plain ASCII apostrophes, Waves-only branding, and no signature", () => {
    const chips = buildScheduleQuickReplies("Avery");
    expect(SCHEDULE_QUICK_REPLY_TEMPLATES).toHaveLength(5);
    for (const chip of chips) {
      expect(chip.fullText).not.toMatch(/[\u2018\u2019\u201C\u201D]/);
      expect(chip.fullText).not.toMatch(/Waves Pest Control/i);
      expect(chip.fullText).not.toMatch(/Adam|Benetti/i);
      expect(chip.fullText).toMatch(/^Hi Avery, it's Waves\. /);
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
