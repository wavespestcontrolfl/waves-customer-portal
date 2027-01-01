import { describe, test, expect } from "vitest";
import { countyPhotoSuggestion, describeTurfProvenance, turfPreviewSf } from "./turfProvenance";

describe("describeTurfProvenance", () => {
  test("labels Manatee pixel turf with imagery date, in-lot + curb strip breakdown, and large AI disagreement warning", () => {
    const prov = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: {
          totalSf: 3995,
          inLotSf: 3802,
          stripSf: 193,
          aiTurfSf: 9000,
          flightYear: 2025,
          imageryWindow: "Dec 2024–Jan 2025",
        },
      },
      aiTurfSqFt: 3995,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 4500,
    });

    expect(prov.pixelActive).toBe(true);
    expect(prov.badgeLabel).toBe("County aerial 3,995 sf");
    expect(prov.displaySource).toBe("County aerial");
    expect(prov.sourceDetail).toBe("Manatee County aerial (Dec 2024–Jan 2025) · 3,802 in-lot + 193 curb strip");
    expect(prov.disagreementWarning).toContain("3,995 sf");
    expect(prov.disagreementWarning).toContain("9,000 sf");
    expect(prov.disagreementWarning).toContain("5,005 sf");
    expect(prov.pendingNote).toBeNull();
  });

  test("names the county photo and height survey for a size measured that way", () => {
    const prov = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "county_photo_height",
        pixelTurf: { totalSf: 5400, inLotSf: 5000, stripSf: 400, imageryWindow: "2026", sourceLabel: "County photo and height survey" },
      },
      aiTurfSqFt: 5400,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: null,
    });
    expect(prov.sourceDetail).toBe("County photo and height survey (2026) · 5,000 in-lot + 400 curb strip");
  });

  test("suppresses disagreement warning when pixel and AI are within 15% or under 750 sf, or when staff confirmed", () => {
    const close = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: { totalSf: 7450, inLotSf: 7354, stripSf: 96, aiTurfSf: 8100 },
      },
      aiTurfSqFt: 7450,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: null,
    });
    expect(close.disagreementWarning).toBeNull();

    const confirmed = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: { totalSf: 3995, inLotSf: 3802, stripSf: 193, aiTurfSf: 9000 },
      },
      aiTurfSqFt: 3995,
      confirmedTurfSqFt: 4200,
      lotEstimateTurfSqFt: null,
    });
    expect(confirmed.displaySource).toBe("Confirmed");
    expect(confirmed.sourceDetail).toBe("Confirmed by staff");
    expect(confirmed.disagreementWarning).toBeNull();
  });

  test("shows pending background note within budget, expires it to retry prompt after 60s, and hides when stale", () => {
    const nowMs = Date.parse("2026-12-19T12:00:30.000Z");
    const pending = describeTurfProvenance({
      enrichedProfile: {
        turfSource: "vision",
        pixelTurfDiag: {
          status: "timeout_deferred",
          reason: "prefetch_tail_timeout",
          attemptedAt: "2026-12-19T12:00:00.000Z",
        },
      },
      aiTurfSqFt: 5200,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 4800,
      nowMs,
    });
    expect(pending.pixelActive).toBe(false);
    expect(pending.badgeLabel).toBe("AI guess 5,200 sf");
    expect(pending.displaySource).toBe("Using AI");
    expect(pending.pendingNote).toContain("finishing in the background");

    const cooling = describeTurfProvenance({
      enrichedProfile: {
        turfSource: "vision",
        pixelTurfDiag: {
          status: "timeout_deferred",
          reason: "prefetch_tail_timeout",
          attemptedAt: "2026-12-19T11:55:00.000Z",
        },
      },
      aiTurfSqFt: 5200,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 4800,
      nowMs,
    });
    expect(cooling.pendingNote).toContain("10 minutes");

    const retryReady = describeTurfProvenance({
      enrichedProfile: {
        turfSource: "vision",
        pixelTurfDiag: {
          status: "timeout_deferred",
          reason: "prefetch_tail_timeout",
          attemptedAt: "2026-12-19T11:45:00.000Z",
        },
      },
      aiTurfSqFt: 5200,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 4800,
      nowMs,
    });
    expect(retryReady.pendingNote).toContain("run lookup again to retry");

    const stale = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: { totalSf: 3995, inLotSf: 3802, stripSf: 193, aiTurfSf: 9000 },
        pixelTurfDiag: { status: "timeout_deferred", attemptedAt: "2026-12-19T12:00:00.000Z" },
      },
      aiTurfSqFt: null,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 6000,
      lookupStale: true,
      nowMs,
    });
    expect(stale.pixelActive).toBe(false);
    expect(stale.badgeLabel).toBe("Lot est. 6,000 sf");
    expect(stale.pendingNote).toBeNull();
  });

  test("distinguishes county_prior estimates from AI guesses and warns when explicit AI zero disagrees with pixel turf", () => {
    const countyPrior = describeTurfProvenance({
      enrichedProfile: { turfSource: "county_prior" },
      aiTurfSqFt: 4100,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 4100,
    });
    expect(countyPrior.badgeLabel).toBe("County est. 4,100 sf");
    expect(countyPrior.displaySource).toBe("County estimate");
    expect(countyPrior.sourceDetail).toBe("Estimated from county records");

    const zeroAi = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: { totalSf: 4500, inLotSf: 4200, stripSf: 300, aiTurfSf: 0 },
      },
      aiTurfSqFt: 4500,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: null,
    });
    expect(zeroAi.disagreementWarning).toContain("AI guess (0 sf)");
    expect(zeroAi.disagreementWarning).toContain("4,500 sf");
  });

  test("names the county photo as the source of a suggested size, until a person confirms it", () => {
    const home = {
      enrichedProfile: { turfObservation: "unobservable", estimatedTurfSf: 0 },
      aiTurfSqFt: 0,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 3200,
      countyPhoto: { turfSf: 3200, flown: "Dec 2025 to Feb 2026" },
    };
    expect(describeTurfProvenance(home)).toMatchObject({
      badgeLabel: "County photo 3,200 sf", displaySource: "County photo", sourceDetail: "County photo, Dec 2025 to Feb 2026",
    });
    expect(describeTurfProvenance({ ...home, confirmedTurfSqFt: 3000 }).displaySource).toBe("Confirmed");
  });

  test("shows the county photo size only for the home it was read for", () => {
    const profile = { turfObservation: "unobservable", turfFallbackPreviewSf: 2368, countyPhotoLawn: { turfSf: 3200 } };
    const same = { lot: false, building: false };
    const preview = (over) => turfPreviewSf({ profile, dimsChanged: same, enginePreviewSf: 2400, lotSqFt: 6275, ...over });
    expect(preview()).toBe(3200);
    expect(preview({ dimsChanged: { lot: true, building: false } })).toBe(2400);
    expect(preview({ profile: { ...profile, countyPhotoLawn: undefined } })).toBe(2400);
    expect(preview({ profile: { ...profile, countyPhotoLawn: undefined }, enginePreviewSf: null })).toBe(2368);
    expect(preview({ dimsChanged: { lot: true, building: false }, enginePreviewSf: null })).toBeNull();
    expect(countyPhotoSuggestion({ ...profile, turfObservation: undefined }, same)).toBeUndefined();
  });
});
