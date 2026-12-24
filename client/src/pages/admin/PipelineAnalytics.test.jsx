import { describe, expect, it } from "vitest";
import { isFollowUpOverdueEstimate, isGoingColdEstimate, isPickReasonEstimate } from "./PipelineAnalytics";
import { isCallableEstimate, isCallTodayEstimate } from "@estimate-call-today";

const NOW = new Date("2026-05-15T12:00:00.000Z");

function daysAgo(days) {
  return new Date(NOW.getTime() - days * 86400000).toISOString();
}

function hoursAgo(hours) {
  return new Date(NOW.getTime() - hours * 3600000).toISOString();
}

function estimate(overrides = {}) {
  return {
    id: overrides.id || "estimate",
    status: "sent",
    monthlyTotal: 100,
    createdAt: daysAgo(1),
    serviceInterest: "pest control",
    ...overrides,
  };
}

describe("engagement-based idle checks", () => {
  it("does not flag follow-up overdue when the customer re-engaged recently", () => {
    const e = estimate({
      id: "re-engaged",
      status: "viewed",
      viewedAt: hoursAgo(120),
      lastViewedAt: hoursAgo(20),
    });
    expect(isFollowUpOverdueEstimate(e, NOW.getTime())).toBe(false);

    const clicked = estimate({
      id: "clicked",
      status: "viewed",
      viewedAt: hoursAgo(120),
      lastClickedAt: hoursAgo(10),
    });
    expect(isFollowUpOverdueEstimate(clicked, NOW.getTime())).toBe(false);
  });

  it("flags follow-up overdue once a viewed offer is quiet past the going-cold window (7d+)", () => {
    const e = estimate({
      id: "stale",
      status: "viewed",
      viewedAt: hoursAgo(200),
      lastViewedAt: hoursAgo(180),
    });
    // 180h idle is past the 7d cold window → follow-up overdue, not going cold.
    expect(isFollowUpOverdueEstimate(e, NOW.getTime())).toBe(true);
    expect(isGoingColdEstimate(e, NOW.getTime())).toBe(false);
  });

  it("treats sent-but-never-opened past 72h as follow-up overdue, not going cold (disjoint buckets)", () => {
    const e = estimate({
      id: "unopened",
      status: "sent",
      sentAt: hoursAgo(96),
      viewedAt: null,
    });
    expect(isFollowUpOverdueEstimate(e, NOW.getTime())).toBe(true);
    expect(isGoingColdEstimate(e, NOW.getTime())).toBe(false);
  });

  it("keeps going-cold and follow-up-overdue disjoint (no offer in both)", () => {
    const now = NOW.getTime();
    const cases = [
      estimate({ id: "cold", status: "viewed", viewedAt: hoursAgo(100) }), // 48–168h → cold
      estimate({ id: "viewed-overdue", status: "viewed", viewedAt: hoursAgo(200) }), // 7d+ → overdue
      estimate({ id: "sent-overdue", status: "sent", sentAt: hoursAgo(96), viewedAt: null }), // unopened → overdue
    ];
    for (const e of cases) {
      expect(isGoingColdEstimate(e, now) && isFollowUpOverdueEstimate(e, now)).toBe(false);
    }
    expect(isGoingColdEstimate(cases[0], now)).toBe(true);
    expect(isFollowUpOverdueEstimate(cases[1], now)).toBe(true);
    expect(isFollowUpOverdueEstimate(cases[2], now)).toBe(true);
  });

  it("uses last engagement for the going-cold window", () => {
    const reEngaged = estimate({
      id: "warm",
      status: "viewed",
      viewedAt: hoursAgo(120),
      lastViewedAt: hoursAgo(20),
    });
    expect(isGoingColdEstimate(reEngaged, NOW.getTime())).toBe(false);

    const cold = estimate({
      id: "cold",
      status: "viewed",
      viewedAt: hoursAgo(120),
      lastViewedAt: hoursAgo(60),
    });
    expect(isGoingColdEstimate(cold, NOW.getTime())).toBe(true);

    const beyondWindow = estimate({
      id: "final",
      status: "viewed",
      viewedAt: hoursAgo(200),
    });
    expect(isGoingColdEstimate(beyondWindow, NOW.getTime())).toBe(false);
  });
});

describe("isCallTodayEstimate", () => {
  const NOW_MS = NOW.getTime();
  const viewedOffer = (hours, extra = {}) =>
    estimate({
      status: "viewed",
      customerPhone: "+19415550101",
      viewedAt: hoursAgo(hours),
      lastViewedAt: hoursAgo(hours),
      ...extra,
    });
  const minutesAgo = (minutes) =>
    new Date(NOW_MS - minutes * 60000).toISOString();

  it("covers 2h through 48h of the last engagement, edges included", () => {
    const at = (minutes) =>
      isCallTodayEstimate(
        viewedOffer(0, { viewedAt: minutesAgo(minutes), lastViewedAt: minutesAgo(minutes) }),
        NOW_MS,
      );
    expect(at(119)).toBe(false); // 1h59m
    expect(at(120)).toBe(true); // 2h
    expect(at(48 * 60)).toBe(true); // 48h
    expect(at(48 * 60 + 1)).toBe(false); // 48h01m
  });

  it("keys off the latest touch, not the first view", () => {
    const reopened = viewedOffer(60, { lastViewedAt: hoursAgo(5) });
    expect(isCallTodayEstimate(reopened, NOW_MS)).toBe(true);
    const freshClick = viewedOffer(30, { lastClickedAt: hoursAgo(1) });
    expect(isCallTodayEstimate(freshClick, NOW_MS)).toBe(false);
  });

  it("drops the offer once someone called or followed up after the last engagement", () => {
    expect(isCallTodayEstimate(viewedOffer(10, { lastCalledAt: hoursAgo(3) }), NOW_MS)).toBe(false);
    expect(isCallTodayEstimate(viewedOffer(10, { lastFollowUpAt: hoursAgo(3) }), NOW_MS)).toBe(false);
    // Contact BEFORE the customer's last touch does not count.
    expect(isCallTodayEstimate(viewedOffer(10, { lastCalledAt: hoursAgo(20), lastFollowUpAt: hoursAgo(30) }), NOW_MS)).toBe(true);
    expect(isCallTodayEstimate(viewedOffer(10, { lastCalledAt: null }), NOW_MS)).toBe(true);
  });

  // Owner 2026-11-20 (D1 A): every outcome tapped on the row counts, No answer and Call back too.
  it.each(["booked", "call_back", "not_interested", "no_answer"])(
    "drops the offer once a %s outcome is logged after the last engagement, until the customer touches it again",
    (outcome) => {
      const logged = (hours) => ({ outcome, at: hoursAgo(hours), by: "Virginia" });
      expect(isCallTodayEstimate(viewedOffer(10, { lastCallOutcome: logged(3) }), NOW_MS)).toBe(false);
      expect(isCallTodayEstimate(viewedOffer(10, { lastCallOutcome: logged(20) }), NOW_MS)).toBe(true);
      expect(isCallTodayEstimate(viewedOffer(10, { lastCallOutcome: null }), NOW_MS)).toBe(true);
    },
  );

  it("needs a viewed, unarchived offer with a phone", () => {
    expect(isCallTodayEstimate(viewedOffer(10, { customerPhone: "" }), NOW_MS)).toBe(false);
    expect(isCallTodayEstimate(viewedOffer(10, { customerPhone: undefined }), NOW_MS)).toBe(false);
    expect(isCallTodayEstimate(viewedOffer(10, { archivedAt: hoursAgo(1) }), NOW_MS)).toBe(false);
    expect(isCallTodayEstimate(viewedOffer(10, { status: "sent" }), NOW_MS)).toBe(false);
    expect(isCallTodayEstimate(estimate({ status: "viewed", customerPhone: "+19415550101" }), NOW_MS)).toBe(false);
  });

  // The row checks alone, which a row held on the page after a call from the list must still pass (codex pre-push P1).
  it("isCallableEstimate is the row checks alone: a viewed, unarchived, delivered offer with a phone, at any age", () => {
    expect(isCallableEstimate(viewedOffer(10))).toBe(true);
    expect(isCallableEstimate(viewedOffer(0))).toBe(true); // opened a moment ago: too fresh for the list, still callable
    expect(isCallableEstimate(viewedOffer(10, { status: "accepted" }))).toBe(false);
    expect(isCallableEstimate(viewedOffer(10, { status: "declined" }))).toBe(false);
    expect(isCallableEstimate(viewedOffer(10, { archivedAt: hoursAgo(1) }))).toBe(false);
    expect(isCallableEstimate(viewedOffer(10, { undeliveredSelfServe: true }))).toBe(false);
    expect(isCallableEstimate(viewedOffer(10, { customerPhone: " " }))).toBe(false);
    expect(isCallableEstimate(null)).toBe(false);
  });

  // The list route marks every row callOutcomeUnknown when its outcome read fails (codex pre-push P1).
  it("withholds an offer whose call outcomes could not be read", () => {
    expect(isCallTodayEstimate(viewedOffer(10, { callOutcomeUnknown: true }), NOW_MS)).toBe(false);
    expect(isCallTodayEstimate(viewedOffer(10, { callOutcomeUnknown: false }), NOW_MS)).toBe(true);
  });

  it("lists no self-serve quote nobody delivered, in any follow-up bucket (zero-follow-up contract, codex pre-push P1)", () => {
    // One offer per bucket; each lands there until the server flags it an undelivered self-serve quote.
    const cases = [
      [isCallTodayEstimate, viewedOffer(10)],
      [isGoingColdEstimate, viewedOffer(72)],
      [isFollowUpOverdueEstimate, viewedOffer(8 * 24)],
      [isFollowUpOverdueEstimate, estimate({ status: "sent", sentAt: hoursAgo(80) })],
    ];
    for (const [bucket, offer] of cases) {
      expect(bucket(offer, NOW_MS)).toBe(true);
      expect(bucket({ ...offer, undeliveredSelfServe: true }, NOW_MS)).toBe(false);
    }
  });

  it("drops an offer from every follow-up bucket once the customer books (owner 2026-12-23)", () => {
    const cases = [
      [isCallTodayEstimate, viewedOffer(10)],
      [isGoingColdEstimate, viewedOffer(72)],
      [isFollowUpOverdueEstimate, viewedOffer(8 * 24)],
      [isFollowUpOverdueEstimate, estimate({ status: "sent", sentAt: hoursAgo(80) })],
    ];
    for (const [bucket, offer] of cases) {
      expect(bucket({ ...offer, bookedSinceSent: false }, NOW_MS)).toBe(true);
      expect(bucket({ ...offer, bookedSinceSent: true }, NOW_MS)).toBe(false);
    }
  });

  it("never shares an offer with Going cold or Follow-up overdue", () => {
    for (let minutes = 0; minutes <= 9 * 24 * 60; minutes += 37) {
      const offer = viewedOffer(0, { viewedAt: minutesAgo(minutes), lastViewedAt: minutesAgo(minutes) });
      const buckets = [
        isCallTodayEstimate(offer, NOW_MS),
        isGoingColdEstimate(offer, NOW_MS),
        isFollowUpOverdueEstimate(offer, NOW_MS),
      ].filter(Boolean);
      expect(buckets.length).toBeLessThanOrEqual(1);
    }
    const edge = viewedOffer(48);
    expect(isCallTodayEstimate(edge, NOW_MS)).toBe(true);
    expect(isGoingColdEstimate(edge, NOW_MS)).toBe(false);
  });
});

describe("isPickReasonEstimate", () => {
  const NOW_MS = NOW.getTime();
  const expired = (extra = {}) =>
    estimate({
      status: "expired",
      disposition: "expired_viewed",
      dispositionSource: "system",
      expiresAt: daysAgo(3),
      ...extra,
    });

  it("lists an opened offer the sweep expired in the last 30 days", () => {
    expect(isPickReasonEstimate(expired(), NOW_MS)).toBe(true);
    expect(isPickReasonEstimate(expired({ expiresAt: daysAgo(30) }), NOW_MS)).toBe(true);
    expect(isPickReasonEstimate(expired({ expiresAt: daysAgo(31) }), NOW_MS)).toBe(false);
  });

  it("leaves out a staff reason, other dispositions, archived and non-expired rows", () => {
    expect(isPickReasonEstimate(expired({ dispositionSource: "staff", disposition: "declined_price" }), NOW_MS)).toBe(false);
    expect(isPickReasonEstimate(expired({ disposition: "expired_unviewed" }), NOW_MS)).toBe(false);
    expect(isPickReasonEstimate(expired({ archivedAt: daysAgo(1) }), NOW_MS)).toBe(false);
    expect(isPickReasonEstimate(expired({ status: "viewed" }), NOW_MS)).toBe(false);
  });
});
