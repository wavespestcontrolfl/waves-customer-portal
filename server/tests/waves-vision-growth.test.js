const protocols = require('../config/protocols.json');
const { extractEpaRegNumber, evaluateEpaJugMatch } = require('../services/epa-jug-guard');
const {
  rankRouteGapOpportunities,
  buildMatchedLawnProgressManifest,
  parseBaitStationVoiceLog,
} = require('../services/waves-vision-growth');

describe('epa-jug-guard deterministic protocol & turf checks', () => {
  test('extracts explicit and bare EPA registration numbers', () => {
    expect(extractEpaRegNumber('LESCO Manicure 6FL EPA Reg. No. 50534-209-10404')).toBe('50534-209-10404');
    expect(extractEpaRegNumber('Quali-Pro T-Nex 53883-353')).toBe('53883-353');
    expect(extractEpaRegNumber('No numbers here')).toBeNull();
  });

  test('flags ornamentals-only Manicure 6FL as mismatch on home lawns without hiding product', () => {
    const res = evaluateEpaJugMatch({
      productName: 'LESCO Manicure 6FL',
      extractedText: 'EPA Reg. No. 50534-209-10404 chlorothalonil',
      serviceType: 'lawn',
      grassType: 'st_augustine',
      protocols,
    });
    expect(res.status).toBe('mismatch');
    expect(res.epaReg).toBe('50534-209-10404');
    expect(res.warnings.join(' ')).toMatch(/Ornamentals-only/i);
    expect(res.draftProductFill).toMatchObject({ productName: 'LESCO Manicure 6FL', needsTechConfirm: true });
  });

  test('warns on LESCO Spectator 41.8% 1/3 rate trap and SpeedZone St. Augustine rules', () => {
    const spec = evaluateEpaJugMatch({
      productName: 'LESCO Spectator T&O',
      extractedText: 'Propiconazole 41.8% EPA 10404-110',
      serviceType: 'lawn',
      grassType: 'St. Augustine',
      protocols,
    });
    expect(spec.status).toBe('caution');
    expect(spec.warnings.join(' ')).toMatch(/ONE-THIRD/i);

    const sz = evaluateEpaJugMatch({
      productName: 'SpeedZone Southern',
      extractedText: 'EPA Reg. No. 2217-835',
      serviceType: 'lawn',
      grassType: 'st_augustine',
      protocols,
    });
    expect(sz.status).toBe('mismatch');
    expect(sz.warnings.join(' ')).toMatch(/any St\. Augustine lawn/i);

    const szEw = evaluateEpaJugMatch({
      productName: 'SpeedZone Southern EW',
      extractedText: 'EPA Reg. No. 2217-1031; 2,4-D 9.02% active ingredient',
      serviceType: 'lawn',
      grassType: 'st_augustine',
      protocols,
    });
    expect(szEw.status).toBe('mismatch');
    expect(szEw.warnings.join(' ')).toMatch(/any St\. Augustine lawn/i);
    expect(szEw.warnings.join(' ')).not.toMatch(/turf injury alert/i);

    const szBahia = evaluateEpaJugMatch({
      productName: 'SpeedZone Southern EW',
      extractedText: 'EPA Reg. No. 2217-1031',
      serviceType: 'lawn',
      grassType: 'bahia',
      protocols,
    });
    expect(szBahia.status).toBe('caution');
    expect(szBahia.warnings.join(' ')).toMatch(/50-85 F/i);
  });

  test('matches approved generics in protocol notes and preserves fertilizer formulation numbers', () => {
    const tnex = evaluateEpaJugMatch({
      productName: 'Quali-Pro T-Nex',
      extractedText: 'EPA Reg. No. 53883-353',
      serviceType: 'lawn',
      grassType: 'st_augustine',
      protocols,
    });
    expect(tnex.protocolMatched).toBe(true);
    expect(tnex.status).toBe('matched');

    const wrongFert = evaluateEpaJugMatch({
      productName: 'LESCO 24-2-11',
      extractedText: 'Fertilizer 24-2-11',
      serviceType: 'lawn',
      grassType: 'bahia',
      protocols,
    });
    expect(wrongFert.protocolMatched).toBe(false);
    expect(wrongFert.status).toBe('unverified');
  });

  test('matches conditional tree_shrub treatments with caution instead of unverified', () => {
    const tritek = evaluateEpaJugMatch({
      productName: 'TriTek spray oil',
      extractedText: 'EPA Reg. No. 48813-1',
      serviceType: 'tree_shrub',
      protocols,
    });
    expect(tritek.protocolMatched).toBe(true);
    expect(tritek.status).toBe('caution');
    expect(tritek.warnings.join(' ')).toMatch(/Conditional protocol treatment/i);

    const merit = evaluateEpaJugMatch({
      productName: 'Merit 2F',
      extractedText: 'EPA Reg. No. 432-1312',
      serviceType: 'tree_shrub',
      protocols,
    });
    expect(merit.protocolMatched).toBe(true);
    expect(merit.status).toBe('caution');
  });

  test('matches approved St. Augustine product Celsius WG cleanly', () => {
    const res = evaluateEpaJugMatch({
      productName: 'Celsius WG',
      extractedText: 'EPA Reg. No. 432-1507',
      serviceType: 'lawn',
      grassType: 'st_augustine',
      protocols,
      catalogProducts: [{ name: 'Celsius WG', epa_reg: '432-1507' }],
    });
    expect(res.status).toBe('matched');
    expect(res.protocolMatched).toBe(true);
    expect(res.warnings).toHaveLength(0);
  });

  test('flags Celsius WG as mismatch on Bahia lawn instead of matching prohibited note', () => {
    const res = evaluateEpaJugMatch({
      productName: 'Celsius WG',
      extractedText: 'EPA Reg. No. 432-1507',
      serviceType: 'lawn',
      grassType: 'bahia',
      protocols,
      catalogProducts: [{ name: 'Celsius WG', epa_reg: '432-1507' }],
    });
    expect(res.status).toBe('mismatch');
    expect(res.protocolMatched).toBe(false);
    expect(res.warnings.join(' ')).toMatch(/No Celsius|not labeled for bahia/i);
  });

  test('flags Anuew EZ as mismatch on Zoysia lawn despite secondary prohibition note', () => {
    const res = evaluateEpaJugMatch({
      productName: 'Anuew EZ',
      extractedText: 'EPA Reg. No. 1001-91',
      serviceType: 'lawn',
      grassType: 'zoysia',
      protocols,
    });
    expect(res.status).toBe('mismatch');
    expect(res.protocolMatched).toBe(false);
    expect(res.warnings.join(' ')).toMatch(/NO Anuew EZ on Zoysia/i);
  });

  test('binds mosquito repeat restriction to Tekko Pro as caution without flagging Crosscheck Plus as mismatch', () => {
    const tekko = evaluateEpaJugMatch({
      productName: 'Tekko Pro',
      extractedText: 'EPA Reg. No. 53883-335',
      serviceType: 'mosquito',
      protocols,
    });
    expect(tekko.status).toBe('caution');
    expect(tekko.warnings.join(' ')).toMatch(/14 days|day 21/i);

    const crosscheck = evaluateEpaJugMatch({
      productName: 'LESCO Crosscheck Plus',
      extractedText: 'EPA Reg. No. 10404-85',
      serviceType: 'mosquito',
      protocols,
    });
    expect(crosscheck.status).toBe('caution');
    expect(crosscheck.warnings.join(' ')).toMatch(/25 ft/i);
    expect(crosscheck.warnings.join(' ')).not.toMatch(/No Tekko Pro/i);
  });

  test('surfaces an explicit unverified warning when a non-protocol jug has a readable EPA number', () => {
    const res = evaluateEpaJugMatch({
      productName: 'Roundup QuikPRO',
      extractedText: 'EPA Reg. No. 524-535',
      serviceType: 'lawn',
      grassType: 'st_augustine',
      protocols,
    });
    expect(res.status).toBe('unverified');
    expect(res.protocolMatched).toBe(false);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.warnings.join(' ')).toMatch(/Not matched.*524-535/i);
  });

  test('warns when serviceType or lawn grassType is omitted instead of returning clean match', () => {
    const noSite = evaluateEpaJugMatch({
      productName: 'Celsius WG',
      extractedText: 'EPA Reg. No. 432-1507',
      protocols,
      catalogProducts: [{ name: 'Celsius WG', epa_reg: '432-1507' }],
    });
    expect(noSite.status).toBe('caution');
    expect(noSite.warnings.join(' ')).toMatch(/Service and turf type were not selected/i);

    const noGrass = evaluateEpaJugMatch({
      productName: 'Celsius WG',
      extractedText: 'EPA Reg. No. 432-1507',
      serviceType: 'lawn',
      protocols,
      catalogProducts: [{ name: 'Celsius WG', epa_reg: '432-1507' }],
    });
    expect(noGrass.status).toBe('caution');
    expect(noGrass.protocolMatched).toBe(false);
    expect(noGrass.warnings.join(' ')).toMatch(/Grass type was not selected/i);
  });
});

describe('waves-vision-growth Phase 2-3 engines', () => {
  test('rankRouteGapOpportunities ranks nearby high-margin pest over distant low-margin lawn', () => {
    const openSlots = [
      { date: '2027-01-12', technicianId: 'tech-matt', technicianName: 'Matt', windowStart: '10:00:00', anchorLat: 27.410, anchorLng: -82.430 },
    ];
    const opportunities = [
      { id: 'opp-lawn-far', serviceKey: 'lawn', lat: 27.200, lng: -82.450, note: 'Far lawn lead' },
      { id: 'opp-pest-near', serviceKey: 'pest', lat: 27.415, lng: -82.432, note: 'Walk-up neighbor pest lead' },
    ];
    const ranked = rankRouteGapOpportunities({ opportunities, openSlots });
    expect(ranked[0].id).toBe('opp-pest-near');
    expect(ranked[0].estimatedProfit).toBe(79.36);
    expect(ranked[0].manualOutreachRequired).toBe(true);
    expect(ranked[0].profitPerDriveMinute).toBeGreaterThan(ranked[1].profitPerDriveMinute);
  });

  test('buildMatchedLawnProgressManifest groups same-angle photos over 6 months', () => {
    const now = new Date('2027-06-15T12:00:00Z');
    const manifest = buildMatchedLawnProgressManifest({
      customerId: 'cust-99',
      now,
      photos: [
        { id: 'p1', s3Key: 'k1.jpg', capturedAt: '2027-01-10T14:00:00Z', caption: 'Front yard curb view' },
        { id: 'p2', s3Key: 'k2.jpg', capturedAt: '2027-04-12T14:00:00Z', caption: 'Front driveway turf recovery' },
        { id: 'p3', s3Key: 'k3.jpg', capturedAt: '2026-06-01T14:00:00Z', caption: 'Front too old' },
        { id: 'p4', s3Key: 'k4.jpg', capturedAt: '2027-05-01T14:00:00Z', caption: 'Rear patio single shot' },
      ],
    });
    expect(manifest.readyForReel).toBe(true);
    expect(manifest.customerSendRequiresApproval).toBe(true);
    expect(manifest.sequences).toHaveLength(1);
    expect(manifest.sequences[0].zone).toBe('front');
    expect(manifest.sequences[0].frameCount).toBe(2);
  });

  test('buildMatchedLawnProgressManifest honors explicit zone before caption keywords', () => {
    const now = new Date('2027-06-15T12:00:00Z');
    const manifest = buildMatchedLawnProgressManifest({
      customerId: 'cust-100',
      now,
      photos: [
        { id: 'b1', zone: 'back', capturedAt: '2027-01-10T14:00:00Z', caption: 'Brown patch in backyard' },
        { id: 'b2', zone: 'back', capturedAt: '2027-04-12T14:00:00Z', caption: 'Rear lawn recovery' },
      ],
    });
    expect(manifest.readyForReel).toBe(true);
    expect(manifest.sequences).toHaveLength(1);
    expect(manifest.sequences[0].zone).toBe('back');
    expect(manifest.sequences[0].frameCount).toBe(2);
  });

  test('parseBaitStationVoiceLog parses spoken rounds and applies later corrections', () => {
    const out = parseBaitStationVoiceLog(
      'Station 4 clean, station 7 half eaten replaced 2 blocks, station 12 missing, station 4 activity replaced 1 block',
      { now: new Date('2027-01-12T15:00:00Z') },
    );
    expect(out.needsTechConfirm).toBe(true);
    expect(out.stations).toHaveLength(3);
    expect(out.stations.find((s) => s.stationNumber === 4)).toMatchObject({ status: 'activity', blocksReplaced: 1 });
    expect(out.stations.find((s) => s.stationNumber === 7)).toMatchObject({ status: 'activity', blocksReplaced: 2 });
    expect(out.stations.find((s) => s.stationNumber === 12)).toMatchObject({ status: 'missing', blocksReplaced: 0 });
    expect(out.summary).toEqual({
      totalLogged: 3,
      activityCount: 2,
      missingCount: 1,
      damagedCount: 0,
      totalBlocksReplaced: 3,
    });
  });

  test('parseBaitStationVoiceLog treats negated activity as clean instead of active', () => {
    const out = parseBaitStationVoiceLog('Station 1 no activity, station 2 zero feeding, station 3 no activity replaced 1 block');
    expect(out.stations.find((s) => s.stationNumber === 1)).toMatchObject({ status: 'clean', blocksReplaced: 0 });
    expect(out.stations.find((s) => s.stationNumber === 2)).toMatchObject({ status: 'clean', blocksReplaced: 0 });
    expect(out.stations.find((s) => s.stationNumber === 3)).toMatchObject({ status: 'activity', blocksReplaced: 1 });
    expect(out.summary.activityCount).toBe(1);
  });
});
