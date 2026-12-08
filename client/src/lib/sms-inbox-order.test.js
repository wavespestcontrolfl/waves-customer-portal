import { describe, expect, it } from "vitest";
import {
  formatWaitTime,
  isThreadNeedsReply,
  partitionAndSortSmsThreads,
} from "./sms-inbox-order";

const NOW = Date.parse("2026-12-09T18:00:00Z");

function makeThread(overrides = {}) {
  return {
    contactPhone: "+19415550101",
    customerName: "Test Customer",
    unread: false,
    unanswered: false,
    spamTagged: false,
    lastTimestamp: "2026-12-09T17:00:00Z",
    inboxHandledAt: null,
    inboxPinnedAt: null,
    messages: [],
    ...overrides,
  };
}

describe("sms-inbox-order", () => {
  it("pins unread and opened-but-unanswered threads above newer automated reminders", () => {
    const unreadLead = makeThread({
      contactPhone: "+19415550101",
      unread: true,
      unanswered: true,
      lastTimestamp: "2026-12-09T15:00:00Z",
      messages: [{ direction: "inbound", messageType: "manual", createdAt: "2026-12-09T15:00:00Z", isRead: false }],
    });
    const readUnanswered = makeThread({
      contactPhone: "+19415550102",
      unread: false,
      unanswered: true,
      lastTimestamp: "2026-12-09T16:00:00Z",
      messages: [{ direction: "inbound", messageType: "manual", createdAt: "2026-12-09T16:00:00Z", isRead: true }],
    });
    const automatedReminder = makeThread({
      contactPhone: "+19415550103",
      unread: false,
      unanswered: false,
      lastTimestamp: "2026-12-09T17:55:00Z",
      messages: [{ direction: "outbound", messageType: "appointment_reminder_24h", createdAt: "2026-12-09T17:55:00Z" }],
    });

    const { needsReply, rest } = partitionAndSortSmsThreads(
      [automatedReminder, unreadLead, readUnanswered],
      { nowMs: NOW },
    );

    expect(needsReply.map((t) => t.contactPhone)).toEqual(["+19415550102", "+19415550101"]);
    expect(needsReply[0].waitLabel).toBe("waiting 2h");
    expect(needsReply[1].waitLabel).toBe("waiting 3h");
    expect(rest.map((t) => t.contactPhone)).toEqual(["+19415550103"]);
  });

  it("removes a thread when marked Done and reopens it if a newer inbound arrives", () => {
    const handled = makeThread({
      unanswered: true,
      inboxHandledAt: "2026-12-09T16:30:00Z",
      messages: [{ direction: "inbound", messageType: "manual", createdAt: "2026-12-09T16:00:00Z" }],
    });
    expect(isThreadNeedsReply(handled, { nowMs: NOW })).toBe(false);

    const reopened = {
      ...handled,
      messages: [
        ...handled.messages,
        { direction: "inbound", messageType: "manual", createdAt: "2026-12-09T17:00:00Z" },
      ],
    };
    expect(isThreadNeedsReply(reopened, { nowMs: NOW })).toBe(true);
  });

  it("keeps explicitly pinned threads in Needs reply and ignores reactions/STOP/old pre-cutoff threads", () => {
    const pinned = makeThread({
      unread: false,
      unanswered: false,
      inboxPinnedAt: "2026-12-09T17:30:00Z",
    });
    const reactionOnly = makeThread({
      unread: true,
      unanswered: false,
      messages: [
        { direction: "inbound", messageType: "manual", createdAt: "2026-12-09T17:00:00Z", isRead: true },
        { direction: "inbound", messageType: "sms_reaction", createdAt: "2026-12-09T17:45:00Z", isRead: false },
      ],
    });
    const optOut = makeThread({
      unread: true,
      messages: [{ direction: "inbound", messageType: "opt_out", createdAt: "2026-12-09T17:45:00Z" }],
    });
    const preShipOld = makeThread({
      unanswered: true,
      messages: [{ direction: "inbound", messageType: "manual", createdAt: "2026-12-05T12:00:00Z" }],
    });

    expect(isThreadNeedsReply(pinned, { nowMs: NOW })).toBe(true);
    expect(isThreadNeedsReply(reactionOnly, { nowMs: NOW })).toBe(false);
    expect(isThreadNeedsReply(optOut, { nowMs: NOW })).toBe(false);
    expect(isThreadNeedsReply(preShipOld, { nowMs: NOW })).toBe(false);
  });

  it("formats wait times cleanly", () => {
    expect(formatWaitTime(NOW - 30_000, NOW)).toBe("just now");
    expect(formatWaitTime(NOW - 25 * 60_000, NOW)).toBe("waiting 25m");
    expect(formatWaitTime(NOW - 4 * 3600_000, NOW)).toBe("waiting 4h");
    expect(formatWaitTime(NOW - 2 * 86400_000, NOW)).toBe("waiting 2d");
  });
});
