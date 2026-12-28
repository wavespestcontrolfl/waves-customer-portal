// The LESCO spreader number for a granular line (spreader-settings.js, config/spreader-settings.json): the product's row nearest
// the line's rate, only within 3% of it; a field-tested row says so, a start number asks for a weigh test. Pure, no database.
const {
  spreaderSetting,
  spreaderForLine,
  spreaderForMixRow,
  spreaderInfoForProduct,
  spreaderCatalog,
  dialRatesFor,
  basisLabel,
  lineLbRate,
  lineLbPer1000,
  settingText,
  config,
  NO_RATE_NUMBER,
  NO_PRODUCT_NUMBER,
} = require('../services/spreader-settings');
const protocol = require('../config/lawn-protocol-v13.json');

describe('the spreader number for a rate', () => {
  test('the field-tested 10-0-22 at 4.5 lb is #12 (field tested)', () => {
    expect(spreaderSetting({ names: ['LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega Turfgrass Granular Fertilizer'], lbPer1000: 4.5 }))
      .toMatchObject({ spreader: 'LESCO rotary', setting: 12, basis: 'tested', text: 'Spreader: LESCO #12 (field tested)' });
  });
  test('a reduced-rate math_estimate reads 9½ and asks for a weigh test; the nearest row for the product wins', () => {
    const name = ['LESCO 24-0-11 with PolyPlus OPTI'];
    expect(spreaderSetting({ names: name, lbPer1000: 3.125 })).toMatchObject({ setting: 9.5, basis: 'math_estimate', text: 'Spreader: LESCO #9½, math estimate. Weigh test at first use.' });
    expect(spreaderSetting({ names: name, lbPer1000: 4.1667 })).toMatchObject({ setting: 11, basis: 'label_minus_4', rowLbPer1000: 4.17 });
  });
  test('3% rule: a rate within 3% of a row takes its number; one further off, or no rate, gets none and a weigh test', () => {
    const name = ['LESCO 44-0-0 100% PolyPlus OPTI120'];
    expect(spreaderSetting({ names: name, lbPer1000: 2.27 * 1.029 }).setting).toBe(7.5);
    expect(spreaderSetting({ names: name, lbPer1000: 2.27 * 0.971 }).setting).toBe(7.5);
    // Both exact 3% boundaries count (float rounding: 2.06 / 2 is 0.030000000000000027 off).
    expect(spreaderSetting({ names: ['Topchoice Granular Insecticide'], lbPer1000: 2.06 }).setting).toBe(8);
    expect(spreaderSetting({ names: ['Topchoice Granular Insecticide'], lbPer1000: 1.94 }).setting).toBe(8);
    expect(spreaderSetting({ names: ['Topchoice Granular Insecticide'], lbPer1000: 2.07 }).setting).toBeNull();
    for (const lbPer1000 of [2.27 * 1.04, 1.135, null]) {
      expect(spreaderSetting({ names: name, lbPer1000 })).toMatchObject({ setting: null, text: NO_RATE_NUMBER });
    }
  });
  test('a granular product with no row says so', () => {
    expect(spreaderSetting({ names: ['Synthetic granule'], lbPer1000: 2 })).toMatchObject({ setting: null, text: NO_PRODUCT_NUMBER });
  });
  test('the liquid Stonewall and the liquid Dimension never match the granular rows', () => {
    expect(spreaderSetting({ names: ['LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide'], lbPer1000: 4.04 }).setting).toBeNull();
    expect(spreaderSetting({ names: ['Dimension 2EW'], lbPer1000: 4.04 }).setting).toBeNull();
  });
  test('newly verified fertilizer and pesticide-granule rows resolve cleanly without leaking onto weigh-test products', () => {
    expect(spreaderSetting({ names: ['LESCO 24-0-10 75% PolyPlus OPTI45'], lbPer1000: 4.16 })).toMatchObject({ setting: 11, basis: 'label_minus_4' });
    expect(spreaderSetting({ names: ['LESCO Stonewall 0.43% 15-0-15'], lbPer1000: 4.02 })).toMatchObject({ setting: 11, basis: 'label_minus_4' });
    // Mini-granular 0-0-8 never copies SGN-240 15-0-15 setting.
    expect(spreaderSetting({ names: ['LESCO Stonewall 0.43% 0-0-8'], lbPer1000: 4.02 })).toMatchObject({ setting: null, text: NO_PRODUCT_NUMBER });
    // Pesticide granules use verified EPA Lesco Commercial Plus settings (no minus-4).
    expect(spreaderSetting({ names: ['Heritage G Granular Fungicide'], lbPer1000: 2 })).toMatchObject({ setting: 10.5, basis: 'label_number', text: 'Spreader: LESCO #10½, label number. Weigh test at first use.' });
    expect(spreaderSetting({ names: ['Heritage G Granular Fungicide'], lbPer1000: 3 }).setting).toBe(13.5);
    expect(spreaderSetting({ names: ['Heritage G Granular Fungicide'], lbPer1000: 4 }).setting).toBe(15.5);
    expect(spreaderSetting({ names: ['Pillar G Intrinsic Fungicide'], lbPer1000: 3 })).toMatchObject({ setting: 12, basis: 'label_number' });
    // Fable 5.2 + Astra 6.2 math-calibrated additions and newly covered in-stock granules.
    expect(spreaderSetting({ names: ['LESCO Atrazine 0.92% 20-0-20 25% PolyPlus OPTI45'], lbPer1000: 3.74 })).toMatchObject({ setting: 10, basis: 'math_estimate' });
    expect(spreaderSetting({ names: ['LESCO Elite 0-0-28 AM 7.5% Fe'], lbPer1000: 1.8 })).toMatchObject({ setting: 8, basis: 'label_number' });
    expect(spreaderSetting({ names: ['LESCO Elite 0-0-28 AM 7.5% Fe'], lbPer1000: 3.6 })).toMatchObject({ setting: 11, basis: 'label_number' });
    expect(spreaderSetting({ names: ['LESCO 0-0-62 AM MOP'], lbPer1000: 1.6 })).toMatchObject({ setting: 6, basis: 'math_estimate' });
    expect(spreaderSetting({ names: ['Dylox 6.2 G Granular Insecticide'], lbPer1000: 2 })).toMatchObject({ setting: 11, basis: 'label_number' });
    expect(spreaderSetting({ names: ['Dylox 6.2 G Granular Insecticide'], lbPer1000: 3 })).toMatchObject({ setting: 14, basis: 'label_number' });
    expect(spreaderSetting({ names: ['ALOFT LC G INSECTICIDE'], lbPer1000: 2 })).toMatchObject({ setting: 10, basis: 'label_number' });
    expect(spreaderSetting({ names: ['ALOFT LC G INSECTICIDE'], lbPer1000: 3 })).toMatchObject({ setting: 15, basis: 'label_number' });
    expect(spreaderSetting({ names: ['The Andersons Humic DG'], lbPer1000: 1 })).toMatchObject({ setting: 10, basis: 'label_number' });
    expect(spreaderSetting({ names: ['The Andersons Humic DG'], lbPer1000: 2 })).toMatchObject({ setting: 12, basis: 'label_number' });
    expect(spreaderSetting({ names: ['The Andersons 17-0-3 Fertilizer with Grubout Plus'], lbPer1000: 3.4 })).toMatchObject({ setting: 12, basis: 'label_number' });
    expect(spreaderInfoForProduct('The Andersons 17-0-3 Fertilizer with Grubout Plus').rows.every((r) => /7-ft swath/i.test(r.note))).toBe(true);
    // Products with no verified LESCO rotary setting stay weigh-test-only.
    for (const prod of ['Snapshot 2.5TG', 'LESCO 8-0-12 Palm', 'LESCO 0-0-16 Palm', 'LESCO 8-2-12 Palm', 'Espoma Organic Soil Acidifier', 'LESCO 13-24-6 Landscape Starter', 'LESCO 8-0-10 100% PolyPlus Landscape', 'LESCO 15-0-15', 'LESCO 17-0-10', 'LESCO 20-2-10', 'LESCO 24-2-11', 'LESCO 7-1-7', 'LESCO 9-0-24', 'PGF Complete 16-4-8', 'LESCO Stonewall 0-0-7']) {
      expect(spreaderSetting({ names: [prod], lbPer1000: 3 })).toMatchObject({ setting: null, text: NO_PRODUCT_NUMBER });
      expect(spreaderInfoForProduct(prod)?.weighTestOnly?.reason?.length).toBeGreaterThan(15);
    }
    // Newly verified label-number granulars use label_number (never blind minus-4).
    expect(spreaderSetting({ names: ['LESCO 0-0-18 Bio KMAG'], lbPer1000: 5.55 })).toMatchObject({ setting: 16, basis: 'label_number' });
    expect(spreaderSetting({ names: ['LESCO 16-4-8 50% PolyPlus'], lbPer1000: 6.25 })).toMatchObject({ setting: 18, basis: 'label_number' });
    expect(spreaderSetting({ names: ['LESCO Elite 0-0-50 AM 18% S'], lbPer1000: 1 })).toMatchObject({ setting: 7, basis: 'label_number' });
    expect(spreaderSetting({ names: ['LESCO Elite 0-0-50 AM 18% S'], lbPer1000: 2 })).toMatchObject({ setting: 9, basis: 'label_number' });
    // Hand-only or non-spread products return null from spreaderForLine and a clear reason from spreaderInfoForProduct.
    for (const prod of ['Advion Insect Granule', 'Advion Fire Ant Bait', 'Southern Ag Manganese Sulfate', '46-0-0 Urea Professional Fertilizer', 'Espoma Organic Alfalfa Meal 2-0-2']) {
      expect(spreaderForLine({ productName: prod, raw: `${prod} — 2 lb per 1,000 sq ft`, rate: 2, rateUnit: 'lb' })).toBeNull();
      expect(spreaderInfoForProduct(prod).noNumber.reason.length).toBeGreaterThan(10);
    }
    expect(config.handheldRule).toMatch(/1235445.*1-7 dial.*two crossing passes/i);
  });
  test('Headway G, Talstar XTRA, Arena 0.25G and T-Storm 2G at the rates their sheets print (owner 2026-12-28)', () => {
    const at = (name, lbPer1000) => spreaderSetting({ names: [name], lbPer1000 });
    expect([2, 3, 4].map((lb) => at('Headway G', lb).setting)).toEqual([8, 9.5, 11]);
    expect([2.3, 4.6].map((lb) => at('Talstar XTRA Granular Insecticide (Verge)', lb).setting)).toEqual([10.5, 14.5]);
    expect([1.84, 2.75].map((lb) => at('Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide', lb).setting)).toEqual([10, 13]);
    expect(at('LESCO T-Storm 2G Fungicide', 3)).toMatchObject({ setting: 9.5, basis: 'start' });
    expect(at('Arena 50 WDG', 2.75).setting).toBeNull();
  });
  test('what a Complete sheet shows: the dial for each rate, and the walking width only when it is not the usual 10 ft', () => {
    expect(dialRatesFor('LESCO T-Storm 2G Fungicide')).toEqual([{ lbPer1000: 3, dial: '9½', walkFt: null }]);
    expect(dialRatesFor('Talstar XTRA Granular Insecticide (Verge)')[0]).toEqual({ lbPer1000: 2.3, dial: '10½', walkFt: 8 });
    expect(dialRatesFor('Pillar G Intrinsic Fungicide')).toEqual([{ lbPer1000: 3, dial: '12', walkFt: 9 }]);
    expect(dialRatesFor('LESCO 10-0-22')).toEqual([{ lbPer1000: 4.5, dial: '12', walkFt: null }]);
    // Its numbers are for the LESCO 705698, not the truck's spreader.
    expect(dialRatesFor('17-0-3 Fertilizer with Grubout Plus')).toEqual([]);
    expect(dialRatesFor('Celsius WG')).toEqual([]);
  });
  test('a row whose source names a walking width carries that width', () => {
    for (const row of config.rows) {
      const named = /(\d+)[ -]ft swath/.exec(row.source);
      if (named) expect([row.productMatch, row.swathFt ?? config.swathFt]).toEqual([row.productMatch, Number(named[1])]);
    }
  });
  test('settingText and the line rate', () => {
    expect([settingText(9.5), settingText(11), settingText(16)]).toEqual(['9½', '11', '16']);
    expect(lineLbPer1000('LESCO 24-0-11 with PolyPlus OPTI — 3.1 lb per 1,000 sq ft (0.75 lb N), spreader')).toBe(3.1);
    expect(lineLbPer1000('Bag — 2 to 3 lb per 1,000 sq ft')).toBeNull();
    // The compact form protocols.json uses: no space between the unit and the slash.
    expect(lineLbPer1000('Bag — 2 lb/1,000 sq ft')).toBe(2);
    expect(lineLbRate('Bag — 1–2 lb/1,000 sq ft')).toEqual({ range: true });
  });
  test('the 13-0-13 bed line reads its bed rate (0.75 lb per 100 sq ft = 7.5 per 1,000), not its nitrogen cap: #16', () => {
    const protocols = JSON.stringify(require('../config/protocols.json'));
    const raw = /13-0-13 ornamental fertilizer \(LESCO 13-0-13[^"\\]*/.exec(protocols)[0];
    expect(raw).toMatch(/caps nitrogen at 1 lb per 1,000 sq ft/);
    expect(lineLbRate(raw)).toEqual({ rate: 7.5 });
    expect(spreaderForLine({ productName: 'LESCO 13-0-13 60% PolyPlus Landscape', raw })).toMatchObject({ setting: 16, text: 'Spreader: LESCO #16, start number. Weigh test at first use.' });
  });
  test('a ranged line states no one rate in any spelling, so it gets no number without a plan rate', () => {
    for (const raw of ['Topchoice — 1 to 2 lb per 1,000 sq ft', 'Topchoice — 1-2 lb per 1,000 sq ft', 'Topchoice — 1\u20132 lb per 1,000 sq ft']) {
      expect(lineLbRate(raw)).toEqual({ range: true });
      expect(spreaderForLine({ productName: 'Topchoice Granular Insecticide', raw })).toMatchObject({ setting: null, text: NO_RATE_NUMBER });
    }
    expect(lineLbRate('Topchoice — 2 lb per 1,000 sq ft')).toEqual({ rate: 2 });
  });
  test('an approved swap matches only the bag applied, at the rate passed: never the recipe bag\'s name or rate', () => {
    const raw = 'LESCO 10-0-22 50% PolyPlus OPTI45 Turfgrass Granular Fertilizer — 4.5 lb per 1,000 sq ft, spreader';
    expect(spreaderForLine({ productName: 'Synthetic swap bag', raw, rate: 4.5, rateUnit: 'lb', substituted: true })).toMatchObject({ setting: null, text: NO_PRODUCT_NUMBER });
    expect(spreaderForLine({ productName: 'LESCO 44-0-0 100% PolyPlus OPTI120', raw, substituted: true })).toMatchObject({ setting: null, text: NO_RATE_NUMBER });
    expect(spreaderForLine({ productName: 'LESCO 44-0-0 100% PolyPlus OPTI120', raw, rate: 2.27, rateUnit: 'lb', substituted: true }).setting).toBe(7.5);
  });
});

describe('the spreader field for one line', () => {
  test('the plan rate in lb wins; else the line\'s own lb rate', () => {
    const raw = 'LESCO 24-0-11 with PolyPlus OPTI — 3.1 lb per 1,000 sq ft (0.75 lb N), spreader';
    expect(spreaderForLine({ productName: 'LESCO 24-0-11 with PolyPlus OPTI', raw, rate: 4.17, rateUnit: 'lb' }).setting).toBe(11);
    expect(spreaderForLine({ productName: 'LESCO 24-0-11 with PolyPlus OPTI', raw, rate: 0.75, rateUnit: 'lb_n' }).setting).toBe(9.5);
  });
  test('a hand-spreader bait and a product on the no-number list get no spreader field', () => {
    expect(spreaderForLine({ productName: 'Synthetic bait', raw: 'Synthetic bait — 3 lb per 1,000 sq ft by hand spreader', rate: 3, rateUnit: 'lb' })).toBeNull();
    expect(spreaderForLine({ productName: 'Advion Insect Granule', raw: 'Advion Insect Granule — 3 lb per 1,000 sq ft', rate: 3, rateUnit: 'lb' })).toBeNull();
  });
});

// Every granular line the v13 program prints (each track's visits and their round and trouble variants) either gets a number at
// the rate it puts down, or its product is on the config's no-number list with a reason. A new granular line cannot ship
// without one. A line that states no rate takes its catalog rate (the 20261005130000 catalog row) from CATALOG_LB below.
const CATALOG_LB = { 'Dylox 6.2 G Granular Insecticide': 3 };
const GRANULAR = /\bspreader\b|hand\s*spreader|\bgranul|\blbs?\s+per\s+1,?000/i;
function programLines(node, out = []) {
  if (Array.isArray(node)) node.forEach((child) => programLines(child, out));
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'primary' || key === 'secondary') && typeof value === 'string') out.push(...value.split('\n').map((line) => line.trim()).filter(Boolean));
      else programLines(value, out);
    }
  }
  return out;
}

describe('every granular line in lawn-protocol-v13.json', () => {
  const lines = [...new Set(programLines(protocol))].filter((line) => line.includes(' — ') && GRANULAR.test(line.split(' — ').slice(1).join(' — ')))
    // A sprayed line that names lb of N only (a liquid) is not granular: its own rate is in fl oz.
    .filter((line) => !/fl\.?\s*oz\s+per\s+1,?000/i.test(line));
  test('the program has granular lines to check', () => {
    expect(lines.length).toBeGreaterThanOrEqual(8);
  });
  test.each(lines.map((line) => [line.slice(0, 70), line]))('%s', (_, line) => {
    const name = line.split(' — ')[0];
    const listed = config.noNumber.find((entry) => name.toLowerCase().includes(entry.productMatch.toLowerCase()));
    if (listed || /hand\s*spreader/i.test(line)) {
      expect((listed?.reason || 'hand spreader').length).toBeGreaterThan(5);
      return;
    }
    const rate = lineLbPer1000(line) ?? CATALOG_LB[name];
    const found = spreaderForLine({ productName: name, raw: line, rate, rateUnit: 'lb' });
    expect(found).toMatchObject({ setting: expect.any(Number) });
  });
});

describe('spreader catalog, product lookup, and mix-row enrichment', () => {
  test('spreaderCatalog returns structured rows with formatted labels and first-use / handheld rules', () => {
    const catalog = spreaderCatalog();
    expect(catalog.spreader).toBe('LESCO rotary');
    expect(catalog.firstUseRule).toMatch(/weigh product in and out/i);
    expect(catalog.handheldRule).toMatch(/1235445/);
    const tested = catalog.rows.find((r) => r.productMatch === 'LESCO 10-0-22');
    expect(tested).toMatchObject({ setting: 12, settingLabel: '#12', basisLabel: 'Field tested' });
    expect(basisLabel('label_number')).toBe('Label number');
    expect(basisLabel('label_minus_4')).toBe('Label minus 4');
    expect(basisLabel('math_estimate')).toBe('Math estimate');
  });

  test('spreaderInfoForProduct resolves dial rows, weigh-test-only, no-number, and returns null for sprays', () => {
    expect(spreaderInfoForProduct('Demand CS')).toBeNull();
    const heritage = spreaderInfoForProduct('Heritage G Granular Fungicide');
    expect(heritage.rows.map((r) => r.settingLabel)).toEqual(['#10½', '#13½', '#15½']);
    const snapshot = spreaderInfoForProduct('Snapshot 2.5TG');
    expect(snapshot.rows).toEqual([]);
    expect(snapshot.weighTestOnly.reason).toMatch(/3 cups/);
    const advion = spreaderInfoForProduct('Advion Insect Granule');
    expect(advion.noNumber.reason).toMatch(/hand spreader/i);
  });

  test('spreaderForMixRow skips sprayed rows and enriches single-rate, multi-rate, and weigh-test granules', () => {
    expect(spreaderForMixRow({ product: 'LESCO 10-0-22', perGallon: { amount: 1, unit: 'fl oz' } })).toBeNull();
    expect(spreaderForMixRow({ product: 'Topchoice Granular Insecticide', dose: '2 lb per 1,000 sq ft' }))
      .toMatchObject({ setting: 8, text: 'Spreader: LESCO #8, start number. Weigh test at first use.' });
    expect(spreaderForMixRow({ product: 'Heritage G', dose: '2 to 4 lb per 1,000 sq ft' }))
      .toMatchObject({ basis: 'multi_rate', text: expect.stringMatching(/#10½ at 2 lb\/1k.*#13½ at 3 lb\/1k.*#15½ at 4 lb\/1k/) });
    expect(spreaderForMixRow({ product: 'Snapshot 2.5TG', dose: '3.45 lb per 1,000 sq ft' }))
      .toMatchObject({ basis: 'weigh_test', text: expect.stringMatching(/3 cups/) });
    expect(spreaderForMixRow({ product: 'Advion Insect Granule', dose: '3 lb per 1,000 sq ft' }))
      .toMatchObject({ basis: 'no_spreader', text: expect.stringMatching(/hand spreader/i) });
  });
});

describe('metadata integrity and all-protocol granular coverage guard', () => {
  const VALID_BASES = new Set(['tested', 'field_tested', 'label_number', 'label_minus_4', 'math_estimate', 'start']);

  test('every spreader row declares an explicit valid basis and field-tested rows include spreader/walker metadata', () => {
    for (const row of config.rows) {
      expect(VALID_BASES.has(row.basis)).toBe(true);
      if (row.basis === 'tested' || row.basis === 'field_tested') {
        expect(row.testedBy).toBeTruthy();
        expect(row.spreaderModel).toBeTruthy();
        expect(Number(row.swathFt)).toBeGreaterThan(0);
      }
    }
  });

  function collectGranularMixRows(node, out = []) {
    if (Array.isArray(node)) node.forEach((child) => collectGranularMixRows(child, out));
    else if (node && typeof node === 'object') {
      if (Array.isArray(node.mixRates)) {
        for (const r of node.mixRates) {
          if (!r || r.perGallon || !r.product) continue;
          const blob = `${r.product} ${r.dose || ''} ${r.note || ''}`;
          if (/\bgranul|\bspreader\b|\bhandheld\b/i.test(blob) && !/sequestar|water-soluble|bucket|gel bait|dry foam|tracking powder|dust/i.test(blob)) {
            out.push(r);
          }
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key !== 'mixRates') collectGranularMixRows(value, out);
      }
    }
    return out;
  }

  test('every granular mixRates row across protocols.json and tree-shrub-field-guide.json has a dial row, weighTestOnly, or noNumber entry', () => {
    const allProtocols = require('../config/protocols.json');
    const tsGuide = require('../config/tree-shrub-field-guide.json');
    const granularRows = [...collectGranularMixRows(allProtocols), ...collectGranularMixRows(tsGuide)];
    expect(granularRows.length).toBeGreaterThanOrEqual(6);
    for (const row of granularRows) {
      const info = spreaderInfoForProduct(row.product);
      expect(info).not.toBeNull();
      const resolved = spreaderForMixRow(row);
      expect(resolved?.text?.length).toBeGreaterThan(10);
    }
  });
});
