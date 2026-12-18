/**
 * Owner ruling 2026-09-30: DeSoto County (Arcadia) is not served. The V2
 * enforce gate already vetoes out_of_service_area, but with V2 disabled, or V2
 * in shadow (DRIVES_ROUTING off), the legacy inbound booking condition made no
 * geographic check and would auto-book an Arcadia address. legacyGeographicVeto
 * is the mode-independent hard veto wired ahead of that booking branch.
 *
 * A full processRecording() run cannot be mocked end-to-end (see
 * call-start-before-call-v2-disabled.test.js), so the decision helper is tested
 * behaviorally and the wiring is pinned structurally. Fictitious data only.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const fs = require('fs');
const CallRecordingProcessor = require('../services/call-recording-processor');

const { legacyGeographicVeto } = CallRecordingProcessor._test;
const source = fs.readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');

describe('legacyGeographicVeto', () => {
  test('V2 disabled: no AV, no county, an Arcadia address is vetoed by locality', () => {
    const veto = legacyGeographicVeto({
      addressValidation: null,
      v2Extraction: null,
      extracted: { address_line1: '100 Example St', city: 'Arcadia', state: 'FL', zip: '34266' },
    });
    expect(veto).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
  });

  test.each(['Lake Suzy', 'Ft. Ogden', 'FT OGDEN', 'Brownville', 'Southeast Arcadia', 'Pine Level'])(
    'V2 disabled: a DeSoto locality stated with no ZIP or county (%s) is vetoed',
    (city) => {
      const veto = legacyGeographicVeto({
        addressValidation: null,
        v2Extraction: null,
        extracted: { address_line1: '100 Example St', city, state: 'FL' },
      });
      expect(veto).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
    },
  );

  test('no stated locality and the on-file read failed: held for review', () => {
    expect(legacyGeographicVeto({
      addressValidation: null, v2Extraction: null,
      extracted: { address_line1: null, city: null, zip: null },
      onFile: { lookupFailed: true },
    })).toEqual({ reason: 'on_file_address_unavailable', county: null });
  });

  test('a stated served locality is judged on its own even when the on-file read failed', () => {
    expect(legacyGeographicVeto({
      addressValidation: null, v2Extraction: null,
      extracted: { address_line1: '100 Example St', city: 'Venice', zip: '34285' },
      onFile: { lookupFailed: true },
    })).toBeNull();
  });

  test('DeSoto ZIP alone (city missing) is vetoed', () => {
    expect(legacyGeographicVeto({ extracted: { zip: '34266-1234' } })).not.toBeNull();
  });

  test('V2 shadow: AV out_of_service_area verdict is vetoed', () => {
    const veto = legacyGeographicVeto({
      addressValidation: { status: 'out_of_service_area', inServiceArea: false, county: 'DeSoto County' },
      v2Extraction: { property: { service_address: { city: 'Arcadia', county: 'DeSoto' } } },
      extracted: { city: 'Arcadia', zip: '34266' },
    });
    expect(veto).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
  });

  test('extracted DeSoto county with no AV verdict is vetoed', () => {
    const veto = legacyGeographicVeto({
      addressValidation: { status: 'api_unavailable', inServiceArea: null },
      v2Extraction: { property: { service_address: { city: 'Somewhere', county: 'DeSoto' } } },
      extracted: { city: 'Somewhere' },
    });
    expect(veto).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
    // A non-DeSoto unserved county with no AV verdict is vetoed by county.
    expect(legacyGeographicVeto({
      addressValidation: { status: 'api_unavailable', inServiceArea: null },
      v2Extraction: { property: { service_address: { county: 'Hardee' } } },
      extracted: { city: 'Somewhere' },
    })).toEqual(expect.objectContaining({ reason: 'county_out_of_service_area' }));
    // A non-DeSoto AV verdict is vetoed by the verdict.
    expect(legacyGeographicVeto({
      addressValidation: { status: 'out_of_service_area', inServiceArea: false, county: 'Hardee County' },
      extracted: { city: 'Somewhere' },
    })).toEqual(expect.objectContaining({ reason: 'address_validation_out_of_service_area' }));
  });

  test('a positive AV verdict is final; served addresses are not vetoed', () => {
    expect(legacyGeographicVeto({
      addressValidation: { status: 'validated_accept', inServiceArea: true, county: 'Manatee County' },
      v2Extraction: { property: { service_address: { county: 'DeSoto' } } },
      extracted: { city: 'Bradenton', zip: '34209' },
    })).toBeNull();
    expect(legacyGeographicVeto({ extracted: { city: 'Bradenton', zip: '34209' } })).toBeNull();
    expect(legacyGeographicVeto({
      v2Extraction: { property: { service_address: { county: 'Sarasota' } } },
      extracted: { city: 'North Port', zip: '34286' },
    })).toBeNull();
  });

  test('a positive AV verdict cannot clear V1 DeSoto locality evidence (Codex r6 P1)', () => {
    // V2 shadow: AV validated V2's served address, V1 extracted Arcadia —
    // the legacy branch books V1's address, so the DeSoto evidence vetoes.
    expect(legacyGeographicVeto({
      addressValidation: { status: 'validated_accept', inServiceArea: true, county: 'Sarasota County', normalized: { city: 'Venice', postal_code: '34285' } },
      v2Extraction: { property: { service_address: { city: 'Venice', postal_code: '34285' } } },
      extracted: { city: 'Arcadia', zip: '34266' },
    })).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
    expect(legacyGeographicVeto({
      addressValidation: { status: 'validated_accept', inServiceArea: true, county: 'Sarasota County' },
      extracted: { city: 'Venice', zip: '34266' },
    })).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
  });

  test('a south-Hillsborough ZIP with no city is vetoed (owner 2026-12-17)', () => {
    expect(legacyGeographicVeto({
      addressValidation: { status: 'out_of_service_area', inServiceArea: false, county: 'Hillsborough County', normalized: { postal_code: '33570' } },
      extracted: {},
    })).toEqual(expect.objectContaining({ reason: 'not_yet_served_locality' }));
  });

  test('south-Hillsborough towns are vetoed in the legacy path (owner 2026-12-17)', () => {
    expect(legacyGeographicVeto({
      addressValidation: { status: 'out_of_service_area', inServiceArea: false, county: 'Hillsborough County' },
      extracted: { city: 'Riverview', zip: '33578' },
    })).toEqual(expect.objectContaining({ reason: 'not_yet_served_locality' }));
  });
});

describe('legacyGeographicVeto: conflicting evidence and on-file address (Codex r2)', () => {
  test('DeSoto ZIP is not laundered by a served-town city', () => {
    expect(legacyGeographicVeto({ extracted: { city: 'Riverview', zip: '34266' } })).not.toBeNull();
  });

  test('DeSoto, Hardee, and Hillsborough AV verdicts all veto Riverview (owner 2026-12-17)', () => {
    expect(legacyGeographicVeto({
      addressValidation: { status: 'out_of_service_area', inServiceArea: false, county: 'DeSoto County' },
      extracted: { city: 'Riverview', zip: '33578' },
    })).not.toBeNull();
    expect(legacyGeographicVeto({
      addressValidation: { status: 'out_of_service_area', inServiceArea: false, county: 'Hardee County' },
      extracted: { city: 'Riverview', zip: '33578' },
    })).not.toBeNull();
    expect(legacyGeographicVeto({
      addressValidation: { status: 'out_of_service_area', inServiceArea: false, county: 'Hillsborough County' },
      extracted: { city: 'Riverview', zip: '33578' },
    })).toEqual(expect.objectContaining({ reason: 'not_yet_served_locality' }));
  });

  test('known caller who states no address: an on-file Arcadia profile is vetoed', () => {
    expect(legacyGeographicVeto({
      extracted: { appointment_confirmed: true },
      onFile: { city: 'Arcadia', zip: '34266', latitude: null, longitude: null },
    })).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
    // City/ZIP blank on file but stored coordinates sit in DeSoto with no served ZIP.
    expect(legacyGeographicVeto({
      extracted: {},
      onFile: { city: null, zip: null, latitude: 27.2159, longitude: -81.8584 },
    })).not.toBeNull();
  });

  test('a stated served locality does not clear an on-file DeSoto address (pre-push audit P1)', () => {
    // The booking keeps the populated stored address, so a returning Arcadia
    // customer who mentions a served town is still held for review.
    expect(legacyGeographicVeto({
      extracted: { city: 'Bradenton', zip: '34209' },
      onFile: { city: 'Arcadia', zip: '34266' },
    })).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
    expect(legacyGeographicVeto({
      addressValidation: { status: 'validated_accept', inServiceArea: true, county: 'Sarasota County' },
      extracted: { city: 'Venice' },
      onFile: { city: null, zip: null, latitude: 27.2159, longitude: -81.8584 },
    })).toEqual(expect.objectContaining({ reason: 'desoto_locality' }));
  });

  test('served on-file profiles pass', () => {
    expect(legacyGeographicVeto({
      extracted: { city: 'Bradenton', zip: '34209' },
      onFile: { city: 'Bradenton', zip: '34209' },
    })).toBeNull();
    expect(legacyGeographicVeto({
      extracted: {},
      onFile: { city: 'Myakka City', zip: '34251', latitude: 27.35, longitude: -82.15 },
    })).toBeNull();
    // Sliver: stored coordinates inside the DeSoto rectangle but a served ZIP.
    expect(legacyGeographicVeto({
      extracted: {},
      onFile: { city: null, zip: '34240', latitude: 27.2, longitude: -82.0 },
    })).toBeNull();
    expect(legacyGeographicVeto({ extracted: {}, onFile: null })).toBeNull();
  });
});

// Owner ruling 2026-10-22: Punta Gorda is not served; the rest of Charlotte
// County is. A positive AV county verdict cannot clear it.
describe('legacyGeographicVeto: Punta Gorda', () => {
  const avCharlotte = { status: 'validated_accept', inServiceArea: true, county: 'Charlotte County' };

  test('Punta Gorda + Charlotte county is vetoed, even with a positive AV verdict', () => {
    expect(legacyGeographicVeto({
      addressValidation: avCharlotte,
      extracted: { city: 'Punta Gorda', zip: '33950', county: 'Charlotte' },
    })).toEqual({ reason: 'punta_gorda_locality', county: 'Charlotte' });
    expect(legacyGeographicVeto({
      v2Extraction: { property: { service_address: { city: 'Punta Gorda', county: 'Charlotte' } } },
      extracted: {},
    })).toEqual(expect.objectContaining({ reason: 'punta_gorda_locality' }));
  });

  test('33950 alone (no city) is vetoed', () => {
    expect(legacyGeographicVeto({ extracted: { zip: '33950' } }))
      .toEqual(expect.objectContaining({ reason: 'punta_gorda_locality' }));
  });

  test('33983 with Punta Gorda is vetoed as Punta Gorda', () => {
    expect(legacyGeographicVeto({ extracted: { city: 'Punta Gorda', zip: '33983' } }))
      .toEqual(expect.objectContaining({ reason: 'punta_gorda_locality' }));
  });

  // The 2026-11-23 hold ended when the second technician was hired: every place on it is served again, exactly as
  // before the hold. No Port Charlotte-without-ZIP review remains either (it existed only for the held shared ZIPs).
  test.each([
    [{ city: 'Port Charlotte', zip: '33980' }], [{ city: 'Port Charlotte', zip: '33981' }], [{ city: 'Deep Creek', zip: '33983' }],
    [{ city: 'Charlotte Harbor' }], [{ city: 'Gulf Cove' }], [{ city: 'El Jobean' }], [{ city: 'Deep Creek' }],
    [{ city: 'Rotonda West' }], [{ zip: '33947' }], [{ zip: '33927' }],
    [{ city: 'Placida' }], [{ city: 'Boca Grande' }], [{ city: 'Babcock Ranch', zip: '33982' }],
    [{ city: 'Port Charlotte', zip: '33948' }], [{ city: 'Port Charlotte' }], [{ city: 'Englewood', zip: '34223' }], [{ city: 'Englewood', zip: '34224' }],
  ])('a place held on 2026-11-23 %j is served again, even with no address validation verdict', (extracted) => {
    expect(legacyGeographicVeto({ addressValidation: avCharlotte, extracted })).toBeNull();
    expect(legacyGeographicVeto({ extracted })).toBeNull();
  });

  test('an on-file address in a place held on 2026-11-23 no longer vetoes', () => {
    expect(legacyGeographicVeto({
      extracted: { city: 'Venice', zip: '34285' },
      onFile: { city: 'Rotonda West', zip: '33947' },
    })).toBeNull();
    expect(legacyGeographicVeto({
      extracted: { city: 'Venice', zip: '34285' },
      onFile: { city: 'Port Charlotte' },
    })).toBeNull();
  });

  // The not-yet-served branch stays wired into the veto (empty list today), and a veto closes the make-up move and the booking branch.
  test('the veto still reads the not-yet-served list, and a veto closes the make-up move and the booking branch', () => {
    expect(source).toContain('cities.some(isNotYetServedLocality) || zips.some(isNotYetServedZip)');
    expect(source).toMatch(/const makeupMoveInPlay = !v2RoutingBlocked && !legacyGeoVeto/);
    expect(source).toContain('&& legacyGeoVeto) {');
  });

  // A ZIP Punta Gorda shares (33980 / 33982 / 33983) with no city beside it is UNVERIFIED (staff review), whatever address
  // validation said about another street: ZIP evidence is bound to its own source (call V1, V2, address validation, stored address).
  test('a shared ZIP with no city is held for review; a served city on it clears it; Punta Gorda is still vetoed', () => {
    const av = { status: 'validated_accept', inServiceArea: true, county: 'Charlotte County', normalized: { city: 'Port Charlotte', postal_code: '33948' } };
    const unknown = { reason: 'shared_zip_city_unknown', county: null };
    for (const zip of ['33980', '33982', '33983']) {
      expect(legacyGeographicVeto({ extracted: { zip } })).toEqual(unknown);
      expect(legacyGeographicVeto({ addressValidation: avCharlotte, extracted: { zip } })).toEqual(unknown);
      // the stored address keeps a street + shared ZIP and no city while AV validated a different street: still unverified
      expect(legacyGeographicVeto({ addressValidation: av, extracted: { city: 'Port Charlotte', zip: '33948' }, onFile: { city: '', zip } })).toEqual(unknown);
      expect(legacyGeographicVeto({ addressValidation: av, extracted: {}, onFile: { zip } })).toEqual(unknown);
      expect(legacyGeographicVeto({ v2Extraction: { property: { service_address: { postal_code: zip } } }, extracted: { city: 'Venice', zip: '34285' } })).toEqual(unknown);
      expect(legacyGeographicVeto({ addressValidation: { ...av, normalized: { postal_code: zip } }, extracted: { city: 'Port Charlotte', zip } })).toEqual(unknown);
    }
    // a served city on the shared ZIP clears it, on every source
    expect(legacyGeographicVeto({ addressValidation: avCharlotte, extracted: { city: 'Port Charlotte', zip: '33983' } })).toBeNull();
    expect(legacyGeographicVeto({ addressValidation: avCharlotte, extracted: { city: 'Babcock Ranch', zip: '33982' } })).toBeNull();
    expect(legacyGeographicVeto({ extracted: { city: 'Venice', zip: '34285' }, onFile: { city: 'Deep Creek', zip: '33983' } })).toBeNull();
    // a stored city that is only what the ZIP maps to (the lead webhook fills it in for a cityless submission) is not evidence
    expect(legacyGeographicVeto({ extracted: { city: 'Venice', zip: '34285' }, onFile: { city: 'Port Charlotte', zip: '33983' } })).toEqual(unknown);
    expect(legacyGeographicVeto({ extracted: { city: 'Venice', zip: '34285' }, onFile: { city: 'Babcock Ranch', zip: '33982' } })).toEqual(unknown);
    // a state / ZIP tail an address parse took for a city is not a city either
    expect(legacyGeographicVeto({ extracted: { city: 'FL 33982', zip: '33982' } })).toEqual(unknown);
    expect(legacyGeographicVeto({ extracted: { city: 'NE', zip: '33982' } })).toEqual(unknown);
    expect(legacyGeographicVeto({ extracted: { city: 'Punta Gorda FL 33982', zip: '33982' } })).toEqual(expect.objectContaining({ reason: 'punta_gorda_locality' }));
    // a failed on-file read adds no shared-ZIP evidence (its own fail-closed rule applies)
    expect(legacyGeographicVeto({ extracted: { city: 'Venice', zip: '34285' }, onFile: { lookupFailed: true, zip: '33983' } })).toBeNull();
    // Punta Gorda on a shared ZIP is still vetoed as Punta Gorda
    expect(legacyGeographicVeto({ extracted: { city: 'Punta Gorda', zip: '33982' } })).toEqual(expect.objectContaining({ reason: 'punta_gorda_locality' }));
  });

  test('the shared-ZIP review is filed as service_area_unverified, every other veto as out_of_service_area, in both handlers', () => {
    const { geoVetoSkipReason } = CallRecordingProcessor._test;
    expect(geoVetoSkipReason({ reason: 'shared_zip_city_unknown' })).toBe('service_area_unverified');
    expect(geoVetoSkipReason({ reason: 'on_file_address_unavailable' })).toBe('service_area_unverified');
    for (const reason of ['not_yet_served_locality', 'punta_gorda_locality', 'desoto_locality']) expect(geoVetoSkipReason({ reason })).toBe('out_of_service_area');
    expect(source).toContain('const geoSkipReason = geoVetoSkipReason(legacyGeoVeto);');
    expect(source).toContain('const fencedSkipReason = geoVetoSkipReason(schedErr.fencedGeoVeto);');
  });

  test('North Port and Venice are served', () => {
    expect(legacyGeographicVeto({ addressValidation: { status: 'validated_accept', inServiceArea: true, county: 'Sarasota County' }, extracted: { city: 'North Port', zip: '34287' } })).toBeNull();
    expect(legacyGeographicVeto({ addressValidation: { status: 'validated_accept', inServiceArea: true, county: 'Sarasota County' }, extracted: { city: 'North Port', zip: '34291' } })).toBeNull();
  });

  test('an on-file Punta Gorda address vetoes even when the call names a served town', () => {
    expect(legacyGeographicVeto({
      extracted: { city: 'Port Charlotte', zip: '33948' },
      onFile: { city: 'Punta Gorda', zip: '33950' },
    })).toEqual(expect.objectContaining({ reason: 'punta_gorda_locality' }));
    expect(legacyGeographicVeto({
      extracted: {},
      onFile: { city: 'Punta Gorda', zip: '33983' },
    })).toEqual(expect.objectContaining({ reason: 'punta_gorda_locality' }));
  });
});

describe('legacy booking branch wiring', () => {
  test('only a VALID V2 extraction feeds the veto, and the on-file row is read before the booking branch', () => {
    const callAt = source.indexOf('legacyGeoVeto = legacyGeographicVeto({');
    expect(callAt).toBeGreaterThan(-1);
    const call = source.slice(callAt, callAt + 260);
    expect(call).toContain('v2Extraction: v2CanonicalExtraction');
    expect(call).not.toContain('v2Result?.extraction');
    expect(call).toContain('onFile: onFileGeo');
    expect(source.slice(callAt - 900, callAt)).toContain("db('customers').where({ id: customerId }).first('city', 'zip', 'latitude', 'longitude')");
  });

  test('a failed on-file read fails closed instead of passing as no evidence', () => {
    const callAt = source.indexOf('legacyGeoVeto = legacyGeographicVeto({');
    const catchBlock = source.slice(callAt - 700, callAt);
    expect(catchBlock).toContain('onFileGeo = { lookupFailed: true };');
  });

  test('the fenced booking transaction re-runs the veto on the locked customer row (Codex r6 P2)', () => {
    const fenceAt = source.indexOf('const freshCallCustomer = await trx(\'customers\').where({ id: customer.id }).first();');
    expect(fenceAt).toBeGreaterThan(-1);
    // Window covers the fenced block, including the street-level proof recheck that runs under the same fence.
    const after = source.slice(fenceAt, fenceAt + 4000);
    expect(after).toContain('const fencedGeoVeto = legacyGeographicVeto({');
    expect(after).toContain('onFile: freshCallCustomer');
    expect(after).toMatch(/if \(fencedGeoVeto\) \{\s*const geoErr = new Error\([^;]*;\s*geoErr\.fencedGeoVeto = fencedGeoVeto;\s*throw geoErr;/);
    expect(after.indexOf('fencedGeoVeto')).toBeLessThan(after.indexOf('customer = freshCallCustomer;'));
  });

  test('a fenced geographic veto surfaces as a held booking with a review card (Codex r7 P2)', () => {
    expect(source).toContain('geoErr.fencedGeoVeto = fencedGeoVeto;');
    const catchAt = source.indexOf('} catch (schedErr) {');
    const block = source.slice(catchAt, catchAt + 2200);
    expect(block).toContain('if (schedErr.fencedGeoVeto) {');
    expect(block).toContain('skippedReason: fencedSkipReason');
    expect(block).toContain('bridgeNeedsConfirmation.push(fencedSkipReason)');
    expect(block).toContain('await fileSkippedBookingCard({');
  });

  test('the geographic veto sits ahead of the booking branch and is not keyed on any V2 mode', () => {
    const vetoAt = source.indexOf('&& legacyGeoVeto) {');
    expect(vetoAt).toBeGreaterThan(-1);
    const bookAt = source.indexOf('// Declared OUTSIDE the try so the catch', vetoAt);
    expect(bookAt).toBeGreaterThan(vetoAt);
    const branchHead = source.slice(source.lastIndexOf('} else if (', vetoAt), vetoAt);
    expect(branchHead).toContain('canCreateAppointmentFromCall');
    expect(branchHead).not.toMatch(/CALL_EXTRACTION_V2_(ENABLED|DRIVES_ROUTING)/);
    const branch = source.slice(vetoAt, bookAt);
    // on_file_address_unavailable and shared_zip_city_unknown file as service_area_unverified (geoVetoSkipReason)
    expect(branch).toContain('geoVetoSkipReason(legacyGeoVeto)');
    expect(source).toContain("? 'service_area_unverified'");
    expect(source).toContain(": 'out_of_service_area'");
    expect(branch).toContain('skippedReason: geoSkipReason');
    expect(branch).toContain('bridgeNeedsConfirmation.push(geoSkipReason)');
    expect(branch).toContain('await fileSkippedBookingCard({');
    expect(branch).not.toContain('db(\'scheduled_services\')');
  });
});
