/**
 * Customer service opt-out — the blob half.
 *
 * The route owns the recompute and the guarded write; this pins the surgery:
 * which sections may be dropped, that the prune reaches EVERY replayable input
 * carrier, and that a restore puts back the customer's own quote-time
 * configuration rather than a defaulted guess.
 */
const {
  serviceOptOutRemovableKeys,
  serviceIsPresentInInputs,
  applyServiceOptOutToEstimateData,
  captureServiceOptOutProvenance,
  termiteRestoreProvenance,
  serviceOptOutRestoreBlockedKeys,
  recordServiceOptOutEvent,
  currentlyOptedOutKeys,
  SERVICE_OPT_OUT_KEYS,
} = require('../services/estimate-service-opt-out');

// A pest + lawn estimate in all three carriers, plus a one-time lawn line that
// must survive a recurring-lawn removal.
const pestAndLawn = () => ({
  engineInputs: {
    services: { pest: { apps: 4, version: 'v1' }, lawn: { track: 'st_augustine', tier: 'enhanced' } },
  },
  inputs: {
    services: { pest: { apps: 4 }, lawn: { track: 'st_augustine', tier: 'enhanced' } },
  },
  engineRequest: {
    profile: { homeSqFt: 2000 },
    selectedServices: ['PEST', 'LAWN', 'OT_LAWN'],
    options: { useLawnCostFloor: true, grassType: 'st_augustine', commercialInteriorService: null },
  },
});

const sections = [
  { key: 'pest_control', isRecurring: true },
  { key: 'lawn_care', isRecurring: true },
];

describe('serviceOptOutRemovableKeys', () => {
  it('offers each mapped recurring section when more than one remains', () => {
    expect([...serviceOptOutRemovableKeys(pestAndLawn(), sections)].sort())
      .toEqual(['lawn_care', 'pest_control']);
  });

  it('offers nothing when only one recurring line remains — that is a decline', () => {
    expect(serviceOptOutRemovableKeys(pestAndLawn(), [{ key: 'pest_control', isRecurring: true }]).size).toBe(0);
  });

  it('refuses an ITEMIZED proposal even when proposal.enabled is false', () => {
    // normalizeProposal keys authority on itemization PRESENCE, not `enabled`,
    // so a scaffold with enabled:false and $0 program lines still overrides the
    // engine rows on every renderer and BILLS from them at mark-won. This is
    // deliberately stricter than PUT /:token/interior-service.
    for (const shape of [{ programs: [] }, { buildings: [{}] }, { correctiveWork: [{}] }]) {
      const data = { ...pestAndLawn(), proposal: { enabled: false, ...shape } };
      expect(serviceOptOutRemovableKeys(data, sections).size).toBe(0);
    }
  });

  it('never offers tree_shrub or a commercial line', () => {
    const data = pestAndLawn();
    data.engineInputs.services.treeShrub = { plants: 20 };
    const withTs = [...sections, { key: 'tree_shrub', isRecurring: true }, { key: 'commercial_pest', isRecurring: true }];
    const removable = serviceOptOutRemovableKeys(data, withTs);
    expect(removable.has('tree_shrub')).toBe(false);
    expect(removable.has('commercial_pest')).toBe(false);
    expect(SERVICE_OPT_OUT_KEYS.tree_shrub).toBeUndefined();
  });

  it('never offers an annual-plan termite line because removal erases its replay provenance', () => {
    const data = pestAndLawn();
    data.engineInputs.services.termite_bait = { stations: 12 };
    data.result = { lineItems: [{ service: 'termite_bait', plan: 'annual_protection' }] };
    const withTermite = [...sections, { key: 'termite_bait', isRecurring: true }];

    expect(serviceOptOutRemovableKeys(data, withTermite).has('termite_bait')).toBe(false);
    expect(applyServiceOptOutToEstimateData(data, { serviceKey: 'termite_bait', included: false }))
      .toEqual({ ok: false, reason: 'service_not_removable' });
    expect(data.engineInputs.services.termite_bait).toEqual({ stations: 12 });
  });

  it('never offers a one-time section, a quote-required section, or a multi-service card', () => {
    const data = pestAndLawn();
    const mixed = [
      ...sections,
      { key: 'mosquito', isRecurring: false },
      { key: 'termite_bait', isRecurring: true, quoteRequired: true },
      { key: 'rodent_bait', isRecurring: true, memberKeys: ['rodent_bait', 'pest_control'] },
    ];
    const removable = serviceOptOutRemovableKeys(data, mixed);
    expect(removable.has('mosquito')).toBe(false);
    expect(removable.has('termite_bait')).toBe(false);
    expect(removable.has('rodent_bait')).toBe(false);
  });

  it('never offers a section the inputs do not actually carry — the prune would be a no-op', () => {
    const data = pestAndLawn();
    delete data.engineInputs.services.lawn;
    delete data.inputs.services.lawn;
    data.engineRequest.selectedServices = ['PEST', 'OT_LAWN'];
    expect(serviceOptOutRemovableKeys(data, sections).has('lawn_care')).toBe(false);
    expect(serviceIsPresentInInputs(data, 'lawn_care')).toBe(false);
  });
});

describe('applyServiceOptOutToEstimateData — the prune', () => {
  it('reaches EVERY replayable carrier in one call', () => {
    // Pruning one carrier only lets the next authoritative reprice — or accept —
    // resurrect the line, displaying the reduced price while billing the full one.
    // serverRecomputeFromEstimateData PREFERS engineRequest over engineInputs.
    const data = pestAndLawn();
    const out = applyServiceOptOutToEstimateData(data, { serviceKey: 'lawn_care', included: false });
    expect(out.ok).toBe(true);
    expect(Object.keys(data.engineInputs.services)).toEqual(['pest']);
    expect(Object.keys(data.inputs.services)).toEqual(['pest']);
    expect(data.engineRequest.selectedServices).not.toContain('LAWN');
  });

  it('leaves the ONE-TIME lawn token alone', () => {
    const data = pestAndLawn();
    applyServiceOptOutToEstimateData(data, { serviceKey: 'lawn_care', included: false });
    expect(data.engineRequest.selectedServices).toContain('OT_LAWN');
  });

  it('leaves the estimate-WIDE options intact', () => {
    // useLawnCostFloor and commercialInteriorService are estimate-wide, never
    // service-keyed — clearing either on a service removal would be actively wrong.
    const data = pestAndLawn();
    applyServiceOptOutToEstimateData(data, { serviceKey: 'lawn_care', included: false });
    expect(data.engineRequest.options.useLawnCostFloor).toBe(true);
    expect('commercialInteriorService' in data.engineRequest.options).toBe(true);
  });

  it('refuses an unmapped service key', () => {
    expect(applyServiceOptOutToEstimateData(pestAndLawn(), { serviceKey: 'tree_shrub', included: false }))
      .toEqual({ ok: false, reason: 'service_not_removable' });
  });

  it('refuses when the prune would touch nothing', () => {
    const empty = { engineInputs: { services: {} }, inputs: { services: {} }, engineRequest: { selectedServices: [] } };
    expect(applyServiceOptOutToEstimateData(empty, { serviceKey: 'lawn_care', included: false }).ok).toBe(false);
  });
});

describe('applyServiceOptOutToEstimateData — the restore', () => {
  it('round-trips the customer OWN configuration exactly', () => {
    const data = pestAndLawn();
    const before = JSON.parse(JSON.stringify(data));
    const out = applyServiceOptOutToEstimateData(data, { serviceKey: 'lawn_care', included: false });
    const back = applyServiceOptOutToEstimateData(data, {
      serviceKey: 'lawn_care', included: true, removedInputs: out.removedInputs,
    });
    expect(back.ok).toBe(true);
    expect(data.engineInputs.services.lawn).toEqual(before.engineInputs.services.lawn);
    expect(data.inputs.services.lawn).toEqual(before.inputs.services.lawn);
    expect(data.engineRequest.selectedServices.sort()).toEqual(before.engineRequest.selectedServices.sort());
  });

  it('re-plants the captured pest curve, which the stored result no longer carries', () => {
    // resolveStoredPestPricingVersion: "No stored pest line = pest was just
    // added: genuinely new, caller keeps the live default." Restoring an
    // unstamped pest input would therefore reprice on the LIVE v2 curve rather
    // than the v1 curve the customer was quoted.
    const { resolveStoredPestPricingVersion } = require('../services/estimate-pricing-bundle-utils');
    const data = {
      // Unstamped pest INPUT (no services.pest.version) with a priced stored
      // pest line — the shape that replays on the line's curve.
      engineInputs: { services: { pest: { apps: 4 }, lawn: { track: 'st_augustine' } } },
      result: { recurring: { services: [{ service: 'pest_control', mo: 62 }] } },
    };
    const provenance = captureServiceOptOutProvenance(data, 'pest_control');
    expect(provenance.pestPricingVersion).toBe('v1');

    const out = applyServiceOptOutToEstimateData(data, { serviceKey: 'pest_control', included: false });
    // The write-back replaces `result` WHOLESALE with the reduced engine
    // output, so the stored pest line — the only provenance evidence — is gone.
    data.result = { recurring: { services: [{ service: 'lawn_care', mo: 90 }] } };
    expect(resolveStoredPestPricingVersion(data)).toBeNull();

    applyServiceOptOutToEstimateData(data, {
      serviceKey: 'pest_control', included: true, removedInputs: out.removedInputs, provenance,
    });
    // An explicit stamp WINS in the recompute, which derives one only when the
    // input has none. Without the capture this input would be unstamped against
    // an evidence-less result and reprice on the live v2 default.
    expect(data.engineInputs.services.pest.version).toBe('v1');
  });

  it('refuses a restore with nothing captured', () => {
    expect(applyServiceOptOutToEstimateData(pestAndLawn(), { serviceKey: 'lawn_care', included: true }))
      .toEqual({ ok: false, reason: 'nothing_to_restore' });
  });

  it('refuses restoring a legacy annual-plan termite removal after its result row is gone', () => {
    const data = {
      engineInputs: { services: { pest: { apps: 4 } } },
      engineRequest: {
        profile: { homeSqFt: 2000 },
        selectedServices: ['PEST'],
        options: { termitePlan: 'annual_protection' },
      },
    };
    const removedInputs = {
      engineInputs: { termite_bait: { stations: 12 } },
      inputs: null,
      selected: ['TERMITE_BAIT'],
    };

    expect(applyServiceOptOutToEstimateData(data, {
      serviceKey: 'termite_bait', included: true, removedInputs,
    })).toEqual({ ok: false, reason: 'service_not_removable' });
    expect(data.engineInputs.services.termite_bait).toBeUndefined();
    expect(data.engineRequest.selectedServices).toEqual(['PEST']);
  });

  it('recovers a legacy quarterly sale from the original baseline before restoring an ignored annual request', () => {
    const baseline = {
      engineInputs: { services: { termite_bait: { stations: 12 } } },
      engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['TERMITE_BAIT'], options: { termitePlan: 'annual_protection' } },
      result: { results: { tmBait: { plan: 'quarterly', sta: 12, pricingKnobs: { system: 'trelona', stationCost: 24 } } } },
    };
    const data = {
      engineInputs: { services: { pest: { apps: 4 } } },
      engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: { termitePlan: 'annual_protection' } },
      serviceOptOut: { baseline: JSON.stringify(baseline) },
    };
    const removedInputs = { engineInputs: { termite_bait: { stations: 12 } }, selected: ['TERMITE_BAIT'] };
    const provenance = termiteRestoreProvenance(data, null);
    expect(provenance).toMatchObject({ termiteProgram: 'quarterly', termitePricingKnobs: { stationCost: 24 } });
    expect(applyServiceOptOutToEstimateData(data, {
      serviceKey: 'termite_bait', included: true, removedInputs,
    })).toEqual({ ok: true, removedInputs: null });
    expect(data.engineRequest.options.termitePlan).toBe('quarterly');
    expect(data.engineInputs.services.termite_bait.plan).toBe('quarterly');
  });

  it('keeps a legacy annual sale blocked when its baseline proves annual terms', () => {
    const data = {
      engineInputs: { services: { pest: { apps: 4 } } },
      engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'], options: { termitePlan: 'annual_protection' } },
      serviceOptOut: { baseline: JSON.stringify({ result: { results: { tmBait: { plan: 'annual_protection' } } } }) },
    };
    expect(applyServiceOptOutToEstimateData(data, {
      serviceKey: 'termite_bait', included: true,
      removedInputs: { engineInputs: { termite_bait: { stations: 12 } }, selected: ['TERMITE_BAIT'] },
    })).toEqual({ ok: false, reason: 'service_not_removable' });
  });

  it('hides a baseline-proven annual add-back while preserving another valid restore and staff compensation', () => {
    const removedInputs = { engineInputs: { termite_bait: { stations: 12 } }, selected: ['TERMITE_BAIT'] };
    const baseline = { result: { results: { tmBait: { plan: 'annual_protection', pricingKnobs: {
      plan: 'annual_protection', system: 'trelona', stationCost: 24,
    } } } } };
    const parked = {
      engineInputs: { services: {} },
      engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: [], options: {} },
      serviceOptOut: { baseline: JSON.stringify(baseline), events: [
        { serviceKey: 'termite_bait', included: false, actor: 'staff', removedInputs: JSON.stringify(removedInputs) },
        { serviceKey: 'lawn_care', included: false, actor: 'customer', removedInputs: '{}' },
      ] },
    };
    expect(serviceOptOutRestoreBlockedKeys(parked)).toEqual(['termite_bait']);
    const missingCapture = JSON.parse(JSON.stringify(parked));
    delete missingCapture.serviceOptOut.events[0].removedInputs;
    expect(serviceOptOutRestoreBlockedKeys(missingCapture)).toEqual(['termite_bait']);
    const customerData = JSON.parse(JSON.stringify(parked));
    expect(applyServiceOptOutToEstimateData(customerData, {
      serviceKey: 'termite_bait', included: true, removedInputs,
    })).toEqual({ ok: false, reason: 'service_not_removable' });
    const staffData = JSON.parse(JSON.stringify(parked));
    expect(applyServiceOptOutToEstimateData(staffData, {
      serviceKey: 'termite_bait', included: true, removedInputs, actor: 'staff',
    })).toEqual({ ok: true, removedInputs: null });
    expect(staffData.engineInputs.services.termite_bait.plan).toBe('annual_protection');
    expect(staffData.engineRequest.options.termitePlan).toBe('annual_protection');
    expect(staffData.engineRequest.selectedServices).toContain('TERMITE_BAIT');
    const customerPark = JSON.parse(JSON.stringify(parked));
    customerPark.serviceOptOut.events[0].actor = 'customer';
    expect(applyServiceOptOutToEstimateData(customerPark, {
      serviceKey: 'termite_bait', included: true, removedInputs, actor: 'staff',
    })).toEqual({ ok: false, reason: 'service_not_removable' });
  });

  it('captures sold program and station knobs from a raw-only published engine result', () => {
    const data = {
      engineInputs: { services: { termite_bait: { stations: 12 } } },
      engineResult: { lineItems: [{ service: 'termite_bait', plan: 'quarterly', stations: 12,
        pricingKnobs: { system: 'trelona', stationCost: 24, installMultiplier: 1.45 } }] },
    };
    expect(captureServiceOptOutProvenance(data, 'termite_bait')).toMatchObject({
      termiteProgram: 'quarterly', termitePricingKnobs: { stationCost: 24, installMultiplier: 1.45 },
    });
  });

  it('restores a priced quarterly termite line when an ignored annual request remains', () => {
    const data = {
      engineInputs: { services: { pest: { apps: 4 }, termite_bait: { stations: 12 } } },
      engineRequest: {
        profile: { homeSqFt: 2000 },
        selectedServices: ['PEST', 'TERMITE_BAIT'],
        options: { termitePlan: 'annual_protection' },
      },
      result: { results: { tmBait: { plan: 'quarterly' } } },
    };
    const provenance = captureServiceOptOutProvenance(data, 'termite_bait');
    expect(provenance).toMatchObject({ termiteProgram: 'quarterly' });

    const removed = applyServiceOptOutToEstimateData(data, {
      serviceKey: 'termite_bait', included: false,
    });
    expect(removed.ok).toBe(true);
    data.result = { results: {} };

    expect(applyServiceOptOutToEstimateData(data, {
      serviceKey: 'termite_bait',
      included: true,
      removedInputs: removed.removedInputs,
      provenance,
    })).toEqual({ ok: true, removedInputs: null });
    expect(data.engineInputs.services.termite_bait).toEqual({ stations: 12, plan: 'quarterly' });
    expect(data.engineRequest.selectedServices).toContain('TERMITE_BAIT');
    expect(data.engineRequest.options.termitePlan).toBe('quarterly');
  });
});

describe('the audit record', () => {
  const event = (serviceKey, included) => ({ serviceKey, included, at: '2026-08-31T12:00:00.000Z' });

  it('captures the baseline ONCE, serialized and with serviceOptOut stripped', () => {
    const data = pestAndLawn();
    const baselineSource = JSON.parse(JSON.stringify(data));
    recordServiceOptOutEvent(data, event('lawn_care', false), baselineSource);
    const firstBaseline = data.serviceOptOut.baseline;
    // A STRING, not an object: the baseline carries the complete pre-removal
    // rows/inputs, and recursive detectors that walk every object in
    // estimate_data (collectTermiteFacts) would read the removed service back
    // out of a traversable one (codex #3684 r3 P1).
    expect(typeof firstBaseline).toBe('string');
    expect(JSON.parse(firstBaseline).serviceOptOut).toBeUndefined();

    // A second change must not nest a blob inside a blob, or re-baseline onto
    // the already-reduced estimate.
    recordServiceOptOutEvent(data, event('mosquito', false), JSON.parse(JSON.stringify(data)));
    expect(data.serviceOptOut.baseline).toBe(firstBaseline);
    expect(data.serviceOptOut.events).toHaveLength(2);
  });

  it('serializes the event removedInputs, and readRemovedInputs round-trips them', () => {
    const { readRemovedInputs } = require('../services/estimate-service-opt-out');
    const data = pestAndLawn();
    const applied = applyServiceOptOutToEstimateData(data, { serviceKey: 'lawn_care', included: false });
    recordServiceOptOutEvent(data, { ...event('lawn_care', false), removedInputs: applied.removedInputs }, { ...data });
    const stored = data.serviceOptOut.events[0];
    // Opaque to recursive detectors, exactly like the baseline.
    expect(typeof stored.removedInputs).toBe('string');
    const roundTripped = readRemovedInputs(stored);
    expect(roundTripped.engineInputs.lawn).toEqual({ track: 'st_augustine', tier: 'enhanced' });
    // And a restore from the round-tripped shape is exact.
    const restored = applyServiceOptOutToEstimateData(data, {
      serviceKey: 'lawn_care', included: true, removedInputs: roundTripped,
    });
    expect(restored.ok).toBe(true);
    expect(data.engineInputs.services.lawn).toEqual({ track: 'st_augustine', tier: 'enhanced' });
  });

  it('readRemovedInputs tolerates legacy object-shaped events and garbage', () => {
    const { readRemovedInputs } = require('../services/estimate-service-opt-out');
    expect(readRemovedInputs({ removedInputs: { engineInputs: { lawn: {} } } }))
      .toEqual({ engineInputs: { lawn: {} } });
    expect(readRemovedInputs({ removedInputs: 'not json{' })).toBeNull();
    expect(readRemovedInputs(undefined)).toBeNull();
  });

  it('recognizes the snake_case termite_bait engine key (codex r3 P1)', () => {
    // estimate-add-service-request writes services.termite_bait and the engine
    // consumes that alias — presence detection and the prune must too. The
    // prune also cleans a mirrored `inputs` copy of the same alias.
    const data = {
      engineInputs: { services: { termite_bait: { stations: 12 } } },
      inputs: { services: { termite_bait: { stations: 12 } } },
    };
    expect(serviceIsPresentInInputs(data, 'termite_bait')).toBe(true);
    const applied = applyServiceOptOutToEstimateData(data, { serviceKey: 'termite_bait', included: false });
    expect(applied.ok).toBe(true);
    expect(data.engineInputs.services.termite_bait).toBeUndefined();
    expect(data.inputs.services.termite_bait).toBeUndefined();
    expect(applied.removedInputs.engineInputs.termite_bait).toEqual({ stations: 12 });
  });

  it('a profile-less engineRequest is NOT eligible — the recompute refuses that carrier (r4 P1)', () => {
    // serverRecomputeFromEstimateData translates engineRequest only when
    // req.profile exists; selectedServices alone would advertise a control
    // whose every dry-run 409s.
    const data = { engineRequest: { selectedServices: ['PEST'] } };
    expect(serviceIsPresentInInputs(data, 'pest_control')).toBe(false);
    const withProfile = { engineRequest: { profile: { homeSqFt: 2000 }, selectedServices: ['PEST'] } };
    expect(serviceIsPresentInInputs(withProfile, 'pest_control')).toBe(true);
  });

  it('an inputs-only estimate is NOT eligible — the canonical recompute cannot replay it', () => {
    // serverRecomputeFromEstimateData accepts only engineRequest/engineInputs;
    // advertising removability off `inputs` alone would 409 every preview
    // (pre-push codex P1 on 15ca6d3).
    const data = { inputs: { services: { pest: { apps: 4 } } } };
    expect(serviceIsPresentInInputs(data, 'pest_control')).toBe(false);
  });

  it('currentlyOptedOutKeys reflects the LATEST state per service', () => {
    const data = pestAndLawn();
    recordServiceOptOutEvent(data, event('lawn_care', false), { ...data });
    expect(currentlyOptedOutKeys(data)).toEqual(['lawn_care']);
    recordServiceOptOutEvent(data, event('lawn_care', true), { ...data });
    expect(currentlyOptedOutKeys(data)).toEqual([]);
    expect(currentlyOptedOutKeys({})).toEqual([]);
  });
});

describe('event provenance', () => {
  it('every recorded event carries the caller\'s actor, and the public route calls the rail as the customer (source contract)', () => {
    const src = require('fs').readFileSync(require.resolve('../routes/estimate-public'), 'utf8');
    const idx = src.indexOf('OptOut.recordServiceOptOutEvent(parsedData, {');
    expect(idx).toBeGreaterThan(0);
    const block = src.slice(idx, idx + 800);
    expect(block).toMatch(/\n\s+actor,\n/);
    // Never a hardcoded actor in the rail — that overwrote staff parks (pre-push codex P0).
    expect(block).not.toMatch(/actor: '/);
    expect(src).toMatch(/applyServiceMixChange\(\{ estimate, body: req\.body \|\| \{\}, actor: 'customer' \}\)/);
  });

  it('a customer-driven line addition re-verifies membership INSIDE the write on a locked customer row and refuses with the reprice 409 (GH codex r9 P1)', () => {
    const src = require('fs').readFileSync(require.resolve('../routes/estimate-public'), 'utf8');
    const txStart = src.indexOf('let memberActivatedMidWrite = false;');
    expect(txStart).toBeGreaterThan(0);
    const block = src.slice(txStart, txStart + 6000);
    expect(block).toMatch(/await db\.transaction\(async \(trx\) => \{/);
    // Every new-customer-priced write, the staff park included; the staff compensation restore excepted (GH codex r10 P1).
    // Linked rows lock their own customer; UNLINKED rows re-resolve and lock the prospective owner (GH #6006 r10 P0).
    expect(block).toMatch(/!memberEvidence && !\(actor === 'staff' && mode === 'restore'\)\) \{/);
    expect(block).toMatch(/let ownerIdToLock = estimate\.customer_id \|\| null;/);
    expect(block).toMatch(/ownerIdToLock = await resolveProspectiveOwnerId\(estimate, trx\)/);
    // One common advisory fence serializes booking's customer -> estimate
    // ownership checks with this path's mandated estimate -> customer row
    // order. The estimate owner is revalidated before any customer row lock;
    // drift aborts without taking an unfenced new owner's lock.
    const estimateLock = block.indexOf('await lockEstimateOwnerForUpdate(trx, estimate)');
    const customerLock = block.indexOf("trx('customers').where({ id: ownerIdToLock }).forUpdate().first()");
    expect(estimateLock).toBeGreaterThan(0);
    expect(customerLock).toBeGreaterThan(estimateLock);
    expect(block).toMatch(/isMembershipCustomerRow\(customerRow\)/);
    const after = src.slice(txStart);
    expect(after.indexOf("if (memberActivatedMidWrite) {\n      return { status: 409, body: ({ error: 'reprice_unavailable' }) };")).toBeGreaterThan(0);
  });

  it('allows removal and snapshot-preserving restore for annual_monitoring termite quotes', () => {
    const data = {
      engineInputs: { services: { pest: { apps: 4 }, termite_bait: { stations: 15, plan: 'annual_monitoring' } } },
      engineRequest: {
        profile: { homeSqFt: 2000 },
        selectedServices: ['PEST', 'TERMITE_BAIT'],
        options: { termitePlan: 'annual_monitoring' },
      },
      result: {
        results: {
          tmBait: {
            plan: 'annual_monitoring',
            sta: 15,
            pricingKnobs: {
              plan: 'annual_monitoring',
              system: 'trelona',
              stationCost: 24,
              setupPerStation: 35,
              annualBase: 279,
              annualStep: 60,
              bracketStations: 5,
              bracketFloor: 10,
            },
          },
        },
      },
    };
    const removable = serviceOptOutRemovableKeys(data, [
      { key: 'pest_control', isRecurring: true },
      { key: 'termite_bait', isRecurring: true },
    ]);
    expect(removable.has('termite_bait')).toBe(true);

    const provenance = captureServiceOptOutProvenance(data, 'termite_bait');
    expect(provenance.termiteProgram).toBe('annual_monitoring');
    expect(provenance.termitePricingKnobs).toMatchObject({
      plan: 'annual_monitoring',
      setupPerStation: 35,
      annualBase: 279,
      annualStep: 60,
    });

    const removed = applyServiceOptOutToEstimateData(data, { serviceKey: 'termite_bait', included: false });
    expect(removed.ok).toBe(true);
    delete data.result.results.tmBait;

    const restored = applyServiceOptOutToEstimateData(data, {
      serviceKey: 'termite_bait',
      included: true,
      removedInputs: removed.removedInputs,
      provenance,
    });
    expect(restored).toEqual({ ok: true, removedInputs: null });
    expect(data.engineInputs.services.termite_bait.plan).toBe('annual_monitoring');
    expect(data.engineRequest.options.termitePlan).toBe('annual_monitoring');
  });
});
