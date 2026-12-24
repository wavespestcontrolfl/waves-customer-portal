import { describe, expect, it } from "vitest";

import {
  invoicedSheetResponse,
  isProjectBackedCompletion,
  mergePostPaymentService,
  fastCompleteSheetFor, shortFormKindOf,
  projectReportClosed,
  shouldOpenLawnReserviceFastComplete,
  shouldOpenPestFastComplete,
  shouldOpenSpecialtyFastComplete,
  shouldReopenCompletionAfterPayment,
} from "./dispatchCompletionRouting";
import { reportFlowFields, stationMapKnownOff } from "./pest-fast-complete";

describe("post-payment completion routing", () => {
  it.each(["completed", "cancelled", "no_show", "skipped"])(
    "does not reopen completion for a %s visit",
    (status) => {
      expect(shouldReopenCompletionAfterPayment({ status })).toBe(false);
    },
  );

  it.each(["pending", "confirmed", "rescheduled", "en_route", "on_site"])(
    "reopens completion for an active %s visit",
    (status) => {
      expect(shouldReopenCompletionAfterPayment({ status })).toBe(true);
    },
  );

  it("keeps fresh terminal status while carrying paid invoice state", () => {
    expect(
      mergePostPaymentService(
        { id: "svc-1", status: "completed", checkoutInvoiceStatus: "draft" },
        { id: "svc-1", status: "confirmed", checkoutInvoiceStatus: "paid" },
      ),
    ).toMatchObject({ status: "completed", checkoutInvoiceStatus: "paid" });
  });
});

describe("shouldOpenPestFastComplete (owner 2026-10-05)", () => {
  const pest = (overrides = {}) => ({
    id: "svc-1",
    status: "on_site",
    propertyId: null,
    fastCompleteReportEnabled: true,
    completionProfile: { category: "pest_control", serviceKey: "pest_control_quarterly", findingsType: null },
    ...overrides,
  });

  it("opens for a regular pest visit and a pest re-service while the report gate is on", () => {
    expect(shouldOpenPestFastComplete(pest())).toBe(true);
    expect(shouldOpenPestFastComplete(pest({ completionProfile: { category: "pest_control", serviceKey: "pest_re_service", findingsType: null } }))).toBe(true);
  });

  it("stays off with the gate off, for other service lines, and for closed visits", () => {
    expect(shouldOpenPestFastComplete(pest({ fastCompleteReportEnabled: false }))).toBe(false);
    expect(shouldOpenPestFastComplete(pest({ fastCompleteReportEnabled: undefined }))).toBe(false);
    expect(shouldOpenPestFastComplete(pest({ completionProfile: { category: "lawn_care", findingsType: null } }))).toBe(false);
    for (const status of ["completed", "cancelled", "skipped", "no_show"]) {
      expect(shouldOpenPestFastComplete(pest({ status }))).toBe(false);
    }
  });

  it("stays off for typed and combined profiles, outline traces and a failed project lookup", () => {
    expect(shouldOpenPestFastComplete(pest({ completionProfile: { category: "pest_control", findingsType: "cockroach" } }))).toBe(false);
    expect(shouldOpenPestFastComplete(pest({ completionProfile: { category: "pest_control", findingsType: null, companions: [{ type: "rodent_bait" }] } }))).toBe(false);
    expect(shouldOpenPestFastComplete(pest({ traceVariant: "outline" }))).toBe(false);
    expect(shouldOpenPestFastComplete(pest({ linkedProjectLookupFailed: true }))).toBe(false);
  });

  it("keeps the full form for a row with no premise key and for a visit returning from payment", () => {
    const { propertyId: _omit, ...weekRow } = pest();
    expect(shouldOpenPestFastComplete(weekRow)).toBe(false);
    expect(shouldOpenPestFastComplete(pest({ completionInvoiceAlreadySent: true }))).toBe(false);
    expect(shouldOpenPestFastComplete(pest({ checkoutInvoiceId: "inv-fixture" }))).toBe(false);
    expect(shouldOpenPestFastComplete(pest({ checkoutInvoiceToken: "tok-fixture" }))).toBe(false);
  });
});

describe("shouldOpenSpecialtyFastComplete (owner 2026-10-08)", () => {
  const typed = (overrides = {}) => ({
    id: "svc-typed",
    status: "on_site",
    propertyId: null,
    typedReportFlowEnabled: true,
    completionProfile: { category: "pest_control", serviceKey: "cockroach_control", findingsType: "cockroach" },
    findingsSchema: { type: "cockroach" },
    ...overrides,
  });
  const lane = (overrides = {}) => ({
    id: "svc-lane",
    status: "on_site",
    propertyId: null,
    laneVoiceFillEnabled: true,
    fastCompleteReportEnabled: true,
    completionProfile: { category: "pest_control", serviceKey: "bed_bug_treatment", findingsType: null },
    ...overrides,
  });

  it("opens the sheet for a typed visit the reader reads and for a lane visit", () => {
    expect(shouldOpenSpecialtyFastComplete(typed())).toBe(true);
    expect(shouldOpenSpecialtyFastComplete(lane())).toBe(true);
  });

  it("stays off with the row's flag off, and for a plain pest visit", () => {
    expect(shouldOpenSpecialtyFastComplete(typed({ typedReportFlowEnabled: false }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(typed({ findingsSchema: null }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(lane({ laneVoiceFillEnabled: false }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(lane({ fastCompleteReportEnabled: false }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete({ id: "svc-1", status: "on_site", propertyId: null, fastCompleteReportEnabled: true, completionProfile: { category: "pest_control", findingsType: null } })).toBe(false);
  });

  it("a visit that completes through a project (a WDO inspection, a pre-treat) keeps its own path", () => {
    expect(shouldOpenSpecialtyFastComplete(typed({ completionProfile: { ...typed().completionProfile, projectBacked: true } }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(typed({ completionProfile: { ...typed().completionProfile, requiresProject: true } }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(lane({ linkedProject: { id: "proj-1" } }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(typed({ linkedProjectLookupFailed: true }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(typed({ completionProfileLookupFailed: true }))).toBe(false);
  });

  it("a station visit opens the sheet only once the station map is known to be off", () => {
    const station = typed({ completionProfile: { category: "termite", serviceKey: "termite_bait_monitoring", findingsType: "termite_bait_station" }, findingsSchema: { type: "termite_bait_station" } });
    expect(shouldOpenSpecialtyFastComplete(station)).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(station, { stationMapOff: true })).toBe(true);
  });

  it("keeps this page's guards: closed visits, whole-visit closeouts, combined visits, the payment return and rows with no propertyId key", () => {
    for (const status of ["completed", "cancelled", "skipped", "no_show"]) {
      expect(shouldOpenSpecialtyFastComplete(typed({ status }))).toBe(false);
    }
    expect(shouldOpenSpecialtyFastComplete(typed({ visitCloseoutPacket: { id: "pkt" } }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(typed({ visitId: "v1", visitCloseoutEnabled: true }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(typed({ completionProfile: { ...typed().completionProfile, companions: [{ type: "rodent_bait" }] } }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(typed({ completionInvoiceAlreadySent: true }))).toBe(false);
    expect(shouldOpenSpecialtyFastComplete(typed({ checkoutInvoiceId: "inv-1" }))).toBe(false);
    const { propertyId: _dropped, ...noKey } = typed();
    expect(shouldOpenSpecialtyFastComplete(noKey)).toBe(false);
  });
});

describe("shouldOpenLawnReserviceFastComplete (owner 2026-10-08)", () => {
  const reservice = (overrides = {}) => ({
    id: "svc-lawn-re",
    status: "on_site",
    propertyId: null,
    lawnReserviceFastCompleteEnabled: true,
    completionProfile: { category: "lawn_care", serviceKey: "lawn_re_service", findingsType: "one_time_lawn_treatment" },
    ...overrides,
  });

  it("opens the sheet for an open lawn re-service", () => {
    expect(shouldOpenLawnReserviceFastComplete(reservice())).toBe(true);
  });

  it("stays off for another lawn visit and for closed visits", () => {
    expect(shouldOpenLawnReserviceFastComplete(reservice({ completionProfile: { category: "lawn_care", serviceKey: "lawn_care_recurring", findingsType: null } }))).toBe(false);
    for (const status of ["completed", "cancelled", "skipped", "no_show"]) {
      expect(shouldOpenLawnReserviceFastComplete(reservice({ status }))).toBe(false);
    }
  });

  it("a visit the server's own check refuses opens the full form, not a blocked sheet (Codex P2 on #6140)", () => {
    const profile = reservice().completionProfile;
    expect(shouldOpenLawnReserviceFastComplete(reservice({ completionProfile: { ...profile, companions: [{ type: "rodent_bait" }] } }))).toBe(false);
    expect(shouldOpenLawnReserviceFastComplete(reservice({ completionProfile: { ...profile, findingsType: null } }))).toBe(false);
    expect(shouldOpenLawnReserviceFastComplete(reservice({ completionProfile: { ...profile, projectBacked: true } }))).toBe(false);
    expect(shouldOpenLawnReserviceFastComplete(reservice({ completionProfile: { ...profile, requiresProject: true } }))).toBe(false);
    expect(shouldOpenLawnReserviceFastComplete(reservice({ linkedProject: { id: "proj-1" } }))).toBe(false);
    expect(shouldOpenLawnReserviceFastComplete(reservice({ visitCloseoutPacket: { id: "pkt" } }))).toBe(false);
    expect(shouldOpenLawnReserviceFastComplete(reservice({ visitId: "v1", visitCloseoutEnabled: true }))).toBe(false);
    // A grouped stop with the closeout off still carries its visit id.
    expect(shouldOpenLawnReserviceFastComplete(reservice({ visitId: "v1" }))).toBe(false);
    expect(shouldOpenLawnReserviceFastComplete(reservice({ visit_id: "v1" }))).toBe(false);
  });

  it("keeps this page's guards: the payment return and rows with no propertyId key", () => {
    expect(shouldOpenLawnReserviceFastComplete(reservice({ completionInvoiceAlreadySent: true }))).toBe(false);
    expect(shouldOpenLawnReserviceFastComplete(reservice({ checkoutInvoiceToken: "tok" }))).toBe(false);
    const { propertyId: _dropped, ...noKey } = reservice();
    expect(shouldOpenLawnReserviceFastComplete(noKey)).toBe(false);
  });
});

describe("fastCompleteSheetFor", () => {
  it("names the sheet each visit opens, and null for the full form", () => {
    const base = { id: "svc", status: "on_site", propertyId: null };
    expect(fastCompleteSheetFor({ ...base, fastCompleteReportEnabled: true, completionProfile: { category: "pest_control", findingsType: null } })).toBe("pest");
    expect(fastCompleteSheetFor({ ...base, typedReportFlowEnabled: true, completionProfile: { category: "pest_control", findingsType: "cockroach" }, findingsSchema: { type: "cockroach" } })).toBe("pest");
    expect(fastCompleteSheetFor({ ...base, lawnFastCompleteEnabled: true, completionProfile: { category: "lawn_care", serviceKey: "lawn_care_recurring", findingsType: null } })).toBe("lawn");
    expect(fastCompleteSheetFor({ ...base, completionProfile: { category: "inspection", serviceKey: "wdo_inspection", projectBacked: true } })).toBeNull();
    expect(fastCompleteSheetFor(null)).toBeNull();
  });

  it("a lawn re-service opens its own sheet before the typed rule can claim it", () => {
    expect(fastCompleteSheetFor({
      id: "svc", status: "on_site", propertyId: null,
      lawnReserviceFastCompleteEnabled: true, typedReportFlowEnabled: true, lawnFastCompleteEnabled: true,
      completionProfile: { category: "lawn_care", serviceKey: "lawn_re_service", findingsType: "one_time_lawn_treatment" },
      findingsSchema: { type: "one_time_lawn_treatment" },
    })).toBe("lawn_reservice");
  });
});

describe("stationMapKnownOff (Codex P1 on #6140)", () => {
  it("is true only when the server said the flag is off", () => {
    expect(stationMapKnownOff({ enabled: false, ready: true, known: true })).toBe(true);
    expect(stationMapKnownOff({ enabled: true, ready: true, known: true })).toBe(false);
    expect(stationMapKnownOff({ enabled: false, ready: false, known: false })).toBe(false);
    // A failed load answers off (fail closed): not the server's answer.
    expect(stationMapKnownOff({ enabled: false, ready: true, known: false })).toBe(false);
    expect(stationMapKnownOff({ enabled: false, ready: true })).toBe(false);
    expect(stationMapKnownOff(undefined)).toBe(false);
  });
});

describe("reportFlowFields (the row fields both screens pass the sheet)", () => {
  const station = {
    id: "svc-station", status: "on_site", propertyId: null, typedReportFlowEnabled: true,
    completionProfile: { category: "termite", serviceKey: "termite_bait_monitoring", findingsType: "termite_bait_station" },
    findingsSchema: { type: "termite_bait_station" },
  };

  it("a station visit is in the report flow only while the station map is known off (Codex P2 on #6140)", () => {
    expect(reportFlowFields(station, { stationMapOff: true })).toMatchObject({ reportFlow: true, typedFlow: true, typedType: "termite_bait_station", traceEligible: false });
    // The map turned on, or its read failed, with the sheet open: out of the
    // report flow, so the sheet blocks and points to the full form.
    expect(reportFlowFields(station, { stationMapOff: false })).toMatchObject({ reportFlow: false, typedFlow: false, typedType: null });
  });

  it("a plain pest visit is in the report flow with its trace step, whatever the station map says", () => {
    const pest = { id: "svc", status: "on_site", fastCompleteReportEnabled: true, completionProfile: { category: "pest_control", findingsType: null } };
    expect(reportFlowFields(pest)).toMatchObject({ reportFlow: true, laneFlow: false, typedFlow: false, traceEligible: true });
    expect(reportFlowFields({ ...pest, traceEligible: false }, { stationMapOff: true })).toMatchObject({ reportFlow: true, traceEligible: false });
  });
});

// GATE_FAST_COMPLETE_INVOICED_VISITS (owner 2026-10-09): a visit already
// invoiced, or returning from the payment flow, opens its sheet instead of the
// full form, on the row's `invoicedVisitFastCompleteEnabled` (exactly true).
describe("the invoiced-visit gate on every sheet rule", () => {
  const base = { id: "svc", status: "on_site", propertyId: null };
  const FIXTURES = {
    pest: { ...base, fastCompleteReportEnabled: true, completionProfile: { category: "pest_control", serviceKey: "pest_control_quarterly", findingsType: null } },
    specialty_typed: { ...base, typedReportFlowEnabled: true, completionProfile: { category: "pest_control", serviceKey: "cockroach_control", findingsType: "cockroach" }, findingsSchema: { type: "cockroach" } },
    specialty_lane: { ...base, laneVoiceFillEnabled: true, fastCompleteReportEnabled: true, completionProfile: { category: "pest_control", serviceKey: "bed_bug_treatment", findingsType: null } },
    lawn: { ...base, lawnFastCompleteEnabled: true, completionProfile: { category: "lawn_care", serviceKey: "lawn_care_recurring", findingsType: null } },
    lawn_reservice: { ...base, lawnReserviceFastCompleteEnabled: true, completionProfile: { category: "lawn_care", serviceKey: "lawn_re_service", findingsType: "one_time_lawn_treatment" } },
    tree_shrub: { ...base, treeShrubFastCompleteEnabled: true, completionProfile: { category: "lawn_care", findingsType: "tree_shrub" } },
  };
  FIXTURES.termite_treatment = { ...base, completionProfile: { category: "termite", serviceKey: "termite_trenching", findingsType: "termite_treatment" } };
  FIXTURES.termite_inspection = { ...base, completionProfile: { category: "termite", serviceKey: "termite_inspection", findingsType: "termite_inspection" } };
  FIXTURES.rodent_trapping = { ...base, completionProfile: { category: "rodent", serviceKey: "rodent_trapping", findingsType: "rodent_trapping" } };
  FIXTURES.mosquito = { ...base, completionProfile: { category: "mosquito", serviceKey: "mosquito_monthly", findingsType: null } };
  const SHEET = { mosquito: "mosquito", rodent_trapping: "rodent_trapping", termite_inspection: "termite_inspection", termite_treatment: "termite_treatment", pest: "pest", specialty_typed: "pest", specialty_lane: "pest", lawn: "lawn", lawn_reservice: "lawn_reservice", tree_shrub: "tree_shrub" };
  const MARKERS = {
    completionInvoiceAlreadySent: true,
    checkoutInvoiceId: "inv-fixture",
    checkoutInvoiceToken: "tok-fixture",
  };

  for (const [name, fixture] of Object.entries(FIXTURES)) {
    it(`${name}: opens with no invoice marker whatever the gate says`, () => {
      expect(fastCompleteSheetFor(fixture)).toBe(SHEET[name]);
      expect(fastCompleteSheetFor({ ...fixture, invoicedVisitFastCompleteEnabled: true })).toBe(SHEET[name]);
    });

    for (const [marker, value] of Object.entries(MARKERS)) {
      it(`${name}: a visit carrying ${marker} keeps the full form with the gate off or absent`, () => {
        expect(fastCompleteSheetFor({ ...fixture, [marker]: value })).toBeNull();
        expect(fastCompleteSheetFor({ ...fixture, [marker]: value, invoicedVisitFastCompleteEnabled: false })).toBeNull();
        // Exactly true, as every other row flag.
        expect(fastCompleteSheetFor({ ...fixture, [marker]: value, invoicedVisitFastCompleteEnabled: "true" })).toBeNull();
        expect(fastCompleteSheetFor({ ...fixture, [marker]: value, invoicedVisitFastCompleteEnabled: 1 })).toBeNull();
      });

      it(`${name}: a visit carrying ${marker} opens its sheet with the gate on`, () => {
        expect(fastCompleteSheetFor({ ...fixture, [marker]: value, invoicedVisitFastCompleteEnabled: true })).toBe(SHEET[name]);
      });
    }
  }

  it("the gate does not loosen any other guard: a row with no propertyId key, a closed visit, a grouped lawn re-service", () => {
    for (const [name, fixture] of Object.entries(FIXTURES)) {
      const invoiced = { ...fixture, completionInvoiceAlreadySent: true, invoicedVisitFastCompleteEnabled: true };
      const { propertyId: _dropped, ...noKey } = invoiced;
      expect(fastCompleteSheetFor(noKey), name).toBeNull();
      expect(fastCompleteSheetFor({ ...invoiced, status: "completed" }), name).toBeNull();
    }
    expect(fastCompleteSheetFor({ ...FIXTURES.lawn_reservice, completionInvoiceAlreadySent: true, invoicedVisitFastCompleteEnabled: true, visitId: "v1" })).toBeNull();
  });
});

describe("the termite short forms (owner 2026-12-23)", () => {
  const termite = (overrides = {}, profile = {}) => ({
    id: "svc", status: "confirmed", propertyId: "prop-1", ...overrides,
    completionProfile: { category: "termite", serviceKey: "termite_trenching", findingsType: "termite_treatment", ...profile },
  });

  it("takes trenching, liquid, foam and spot visits", () => {
    for (const serviceKey of ["termite_liquid", "termite_trenching", "termite_spot_treatment", "foam_drill", "foam_recurring"]) {
      expect(fastCompleteSheetFor(termite({}, { serviceKey })), serviceKey).toBe("termite_treatment");
    }
  });

  it("takes a termite inspection, and the pages' one termite slot tells the two apart", () => {
    const inspection = termite({}, { serviceKey: "termite_inspection", findingsType: "termite_inspection" });
    expect(fastCompleteSheetFor(inspection)).toBe("termite_inspection");
    expect(fastCompleteSheetFor({ ...inspection, status: "completed" })).toBeNull();
    expect(fastCompleteSheetFor({ ...inspection, visitId: "v1" })).toBeNull();
    expect([inspection, termite(), null].map(shortFormKindOf)).toEqual(["termite_inspection", "termite_treatment", null]);
    // A saved attempt off today's route has no profile: the sheet that made it.
    expect(shortFormKindOf({ id: "svc", savedCompletionKind: "termite_inspection" })).toBe("termite_inspection");
  });

  it("takes a trapping visit ahead of the report-flow sheet; one with sealing or cleanup, or in a group, keeps that sheet", () => {
    const trapping = (serviceKey, row = {}) => termite(
      { typedReportFlowEnabled: true, findingsSchema: { type: "rodent_trapping" }, ...row }, { category: "rodent", serviceKey, findingsType: "rodent_trapping" },
    );
    for (const key of ["rodent_trapping", "rodent_trapping_followup", "rodent_trap_check_additional", "trap_only_retainer_monthly", "trap_only_retainer_standard", "trap_only_retainer_plus"]) {
      expect(fastCompleteSheetFor(trapping(key)), key).toBe("rodent_trapping");
    }
    for (const key of ["rodent_trapping_exclusion", "rodent_trapping_sanitation", "rodent_trapping_exclusion_sanitation"]) {
      expect(fastCompleteSheetFor(trapping(key)), key).toBe("pest");
    }
    expect(fastCompleteSheetFor(trapping("rodent_trapping", { visitId: "v1" }))).toBe("pest");
    expect(fastCompleteSheetFor(trapping("rodent_trapping", { status: "completed" }))).toBeNull();
  });

  it("takes the mosquito plans and the one-time spray; a misting system or a grouped visit keeps what it had", () => {
    const mosquito = (serviceKey, findingsType = null, row = {}) => termite(
      { laneVoiceFillEnabled: true, typedReportFlowEnabled: true, fastCompleteReportEnabled: true, serviceType: "Mosquito Control", ...row }, { category: "mosquito", serviceKey, findingsType },
    );
    for (const row of [mosquito("mosquito_monthly"), mosquito("mosquito_seasonal"), mosquito("mosquito_one_time", "mosquito_event")]) {
      expect(fastCompleteSheetFor(row), row.completionProfile.serviceKey).toBe("mosquito");
      expect(shortFormKindOf(row)).toBe("mosquito");
    }
    expect(fastCompleteSheetFor(mosquito("mosquito_misting_service"))).not.toBe("mosquito");
    expect(fastCompleteSheetFor(mosquito("mosquito_monthly", null, { visitId: "v1" }))).not.toBe("mosquito");
    expect(fastCompleteSheetFor(mosquito("mosquito_monthly", null, { status: "completed" }))).toBeNull();
  });

  it("leaves pre-treats, WDO, the slab certificate and grouped, project or companion visits on the full form", () => {
    for (const profile of [
      { serviceKey: "termite_pretreatment" }, { serviceKey: "wdo_inspection", findingsType: "wdo_inspection" },
      { serviceKey: "termite_slab_pretreat", findingsType: null }, { companions: [{ type: "cockroach" }] }, { projectBacked: true },
    ]) expect(fastCompleteSheetFor(termite({}, profile)), JSON.stringify(profile)).toBeNull();
    for (const row of [{ visitId: "v1" }, { linkedProject: { id: "p" } }, { status: "completed" }]) {
      expect(fastCompleteSheetFor(termite(row)), JSON.stringify(row)).toBeNull();
    }
  });
});

// Codex round 1 on #6196: the refetch owns the routing flags, so a gate turned
// off while the payment sheet was open reaches the reopened completion.
describe("mergePostPaymentService and the routing flags", () => {
  const pest = { id: "svc", status: "on_site", propertyId: null, fastCompleteReportEnabled: true, completionProfile: { category: "pest_control", serviceKey: "pest_control_quarterly", findingsType: null } };
  const snapshot = { ...pest, checkoutInvoiceId: "inv-fixture", completionInvoiceAlreadySent: true, invoicedVisitFastCompleteEnabled: true };

  it("fresh row false + stale snapshot true = the full form", () => {
    const fresh = { ...pest, invoicedVisitFastCompleteEnabled: false };
    expect(fastCompleteSheetFor(snapshot)).toBe("pest");
    const merged = mergePostPaymentService(fresh, snapshot);
    expect(merged.invoicedVisitFastCompleteEnabled).toBe(false);
    expect(merged.completionInvoiceAlreadySent).toBe(true);
    expect(fastCompleteSheetFor(merged)).toBeNull();
  });

  it("a fresh row that no longer sends the flag drops it", () => {
    const merged = mergePostPaymentService({ ...pest }, snapshot);
    expect(merged.invoicedVisitFastCompleteEnabled).toBeUndefined();
    expect(fastCompleteSheetFor(merged)).toBeNull();
  });

  it("the fresh row owns every *Enabled routing flag, not only this one", () => {
    const merged = mergePostPaymentService(
      { ...pest, fastCompleteReportEnabled: false, lawnFastCompleteEnabled: false },
      { ...snapshot, fastCompleteReportEnabled: true, lawnFastCompleteEnabled: true, treeShrubFastCompleteEnabled: true },
    );
    expect(merged).toMatchObject({ fastCompleteReportEnabled: false, lawnFastCompleteEnabled: false });
    expect(merged.treeShrubFastCompleteEnabled).toBeUndefined();
  });

  it("the gate still on in the fresh row opens the sheet, and the snapshot's invoice fields still ride in", () => {
    const merged = mergePostPaymentService({ ...pest, invoicedVisitFastCompleteEnabled: true }, { ...snapshot, invoicedVisitFastCompleteEnabled: false });
    expect(merged.invoicedVisitFastCompleteEnabled).toBe(true);
    expect(fastCompleteSheetFor(merged)).toBe("pest");
  });

  it("no fresh row: the snapshot is used as it is", () => {
    expect(mergePostPaymentService(null, snapshot)).toBe(snapshot);
  });
});

describe("invoicedSheetResponse", () => {
  const response = { invoiceId: "inv-fixture", invoicePaymentActionRequired: true };
  it("passes the response on for a visit the gate admitted for its invoice", () => {
    for (const marker of [{ checkoutInvoiceId: "inv" }, { checkoutInvoiceToken: "tok" }, { completionInvoiceAlreadySent: true }]) {
      expect(invoicedSheetResponse({ ...marker, invoicedVisitFastCompleteEnabled: true }, response)).toBe(response);
    }
  });
  it("drops it with the gate off or for a visit with no invoice marker, as before", () => {
    expect(invoicedSheetResponse({ checkoutInvoiceId: "inv" }, response)).toBeNull();
    expect(invoicedSheetResponse({ checkoutInvoiceId: "inv", invoicedVisitFastCompleteEnabled: false }, response)).toBeNull();
    expect(invoicedSheetResponse({ invoicedVisitFastCompleteEnabled: true }, response)).toBeNull();
    expect(invoicedSheetResponse(null, response)).toBeNull();
  });
});

// Shared by admin Dispatch (handleComplete) and the Today page, so both send
// the same visits to the project editor.
describe("isProjectBackedCompletion", () => {
  it("follows an explicit profile: a project-backed or project-required profile completes through a project", () => {
    expect(isProjectBackedCompletion({ completionProfile: { projectBacked: true, requiresProject: true } })).toBe(true);
    expect(isProjectBackedCompletion({ completionProfile: { projectBacked: false, requiresProject: true } })).toBe(true);
    expect(isProjectBackedCompletion({ completionProfile: { projectBacked: false, requiresProject: false } })).toBe(false);
  });

  it("lets an explicit service-report profile win over a leftover linked project (house review on #2717)", () => {
    expect(isProjectBackedCompletion({
      completionProfile: { projectBacked: false, requiresProject: false },
      linkedProject: { id: "project-fixture" },
    })).toBe(false);
  });

  it("falls back to the linked project only for a row with no explicit profile", () => {
    expect(isProjectBackedCompletion({ linkedProject: { id: "project-fixture" } })).toBe(true);
    expect(isProjectBackedCompletion({ completionProfile: { category: "lawn_care" }, linkedProject: { id: "project-fixture" } })).toBe(true);
    expect(isProjectBackedCompletion({ completionProfile: null })).toBe(false);
    expect(isProjectBackedCompletion({})).toBe(false);
    expect(isProjectBackedCompletion(null)).toBe(false);
  });
});

describe("projectReportClosed (the Today page's Report entry points)", () => {
  it("ends a project-backed visit whose report is sent or closed, never a draft", () => {
    for (const status of ["sent", "closed"]) {
      expect(projectReportClosed({ completionProfile: { projectBacked: true }, linkedProject: { id: "p", status } })).toBe(true);
      // No profile on the row: the linked project stands for one, as isProjectBackedCompletion reads it.
      expect(projectReportClosed({ linkedProject: { id: "p", status } })).toBe(true);
    }
    expect(projectReportClosed({ completionProfile: { projectBacked: true }, linkedProject: { id: "p", status: "draft" } })).toBe(false);
  });

  it("leaves a service-report visit with a leftover legacy project open: its profile wins", () => {
    for (const status of ["sent", "closed", "draft"]) {
      expect(projectReportClosed({ completionProfile: { projectBacked: false }, linkedProject: { id: "p", status } })).toBe(false);
    }
    expect(projectReportClosed({})).toBe(false);
    expect(projectReportClosed(null)).toBe(false);
  });
});
