/**
 * The spray rain rules (owner 2026-10-26, plan page "Visit-Day Rain Rule", D1 = A, D2 = A): the
 * visit-day spray check judges each product's label rain rule, else the Waves rule of the services
 * whose lines name it for a tank spray, on one odds table (caution above 60%). Owner 2026-10-29 ("i just want
 * to warn techs"): nothing holds; a reading past the 80% tier or a wind / temperature limit is a caution that
 * names it, and the dose always shows. Owner 2026-10-30 (A, A, A): label wind lines at each label's own number, and the fertilizer
 * heavy-rain and Green Flo heat lines, are cautions too.
 */
const jobCard = require('../services/job-card');
const { LABEL_RAIN_RULES, NAMED_RULES, labelRainRuleFor } = require('../config/label-rain-rules');
const { recordSprayRainShadow, _test: shadowTest } = require('../services/spray-rain-rule-shadow');

const { buildSprayCheck } = jobCard;
const { weatherIssue, wavesRainRule, rainRulesFor, lineService } = jobCard._test;

// A 2:00 pm ET start (18:00Z). Hours are the NWS hourly rows the card reads.
const NOW = new Date('2026-09-04T18:00:00Z');
const hours = (pops, extra = {}) => pops.map((rainChance, i) => ({
  startTime: new Date(NOW.getTime() + i * 3600000).toISOString(), temperatureF: 85, windMph: 5, rainChance, ...extra,
}));
const talak = { id: 't', name: 'Atticus Talak 7.9 F', category: 'insecticide', epa_reg_number: '91234-145' };
const sedgehammer = { id: 's', name: 'Sedgehammer Plus', category: 'herbicide', epa_reg_number: '81880-24' };
const heritage = { id: 'h', name: 'Heritage G', category: 'fungicide', epa_reg_number: '100-1323', application_method: 'granular' };
const alpine = { id: 'a', name: 'Alpine WSG', category: 'insecticide', epa_reg_number: '499-561' };
const celsius = { id: 'c', name: 'Celsius WG', category: 'herbicide', epa_reg_number: '101563-141', rainfast_minutes: 180, label_verified_at: '2026-05-28' };
// A catalog wind limit and rain interval, and no label line of its own.
const catalogOnly = { ...celsius, name: 'Catalog Limit Herbicide', epa_reg_number: null };
const PEST = 'Quarterly Pest Control Service';
// The rain rules as the card builds them: each product's Waves rule from the services whose lines name it.
const rulesOn = (products, ...services) => rainRulesFor(products, () => services);
const check = (products, pops, services = [PEST]) => buildSprayCheck({ products, hourly: hours(pops), now: NOW, rainRules: rulesOn(products, ...services) });
const verdict = (product, pops, services) => check([product], pops, services).verdicts[0];

describe('label rain rules config', () => {
  test('every rule carries its label file and page, and quotes the label', () => {
    for (const reg of Object.keys(LABEL_RAIN_RULES)) expect(reg).toMatch(/^\d+-\d+(-\d+)?$/);
    // A product with no EPA number (a fertilizer) is matched by a name pattern, never a stateful /g one.
    for (const { name } of NAMED_RULES) expect(name.global).toBe(false);
    for (const entry of [...Object.values(LABEL_RAIN_RULES), ...NAMED_RULES.map((named) => named.rule)]) {
      // The EPA PPLS file, or the company's current label URL with the day it was read.
      if (/^https:\/\//.test(entry.label)) expect(entry.read).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      else expect(entry.label).toMatch(/^\d{6}-\d{5}-\d{8}\.pdf$/);
      const rules = ['duringRain', 'dryBeforeRain', 'dryWarnOnly', 'barkDry', 'waterIn', 'heat', 'cold', 'wind', 'heavyRain'].filter((k) => entry[k]);
      expect(rules.length).toBeGreaterThan(0);
      // A label with a wind line for each use lists them (LESCO Crosscheck Plus).
      for (const k of rules) {
        for (const line of [].concat(entry[k])) {
          expect(Number.isInteger(line.page)).toBe(true);
          expect(line.quote.length).toBeGreaterThan(20);
        }
      }
      if (entry.dryBeforeRain) expect(entry.dryBeforeRain.hours).toBeGreaterThan(0);
      if (entry.heat) {
        expect(entry.heat.aboveF).toBeGreaterThan(0);
        expect(entry.heat.text.length).toBeGreaterThan(5);
        expect(entry.heat.action.length).toBeGreaterThan(10);
      }
      for (const line of [].concat(entry.wind || [])) {
        expect(line.mph).toBeGreaterThan(0);
        expect(line.services?.global ?? false).toBe(false);
      }
      // Stricter first: only the last line of a list may name no services, or a line after it would never apply.
      if (Array.isArray(entry.wind)) expect(entry.wind.slice(0, -1).every((line) => line.services)).toBe(true);
    }
  });

  test('looks a product up by its catalog EPA number', () => {
    expect(labelRainRuleFor({ epa_reg_number: ' 91234-145 ' }).duringRain.quote).toBe('Do not make applications during rain.');
    expect(labelRainRuleFor({ epa_reg_number: '499-561' })).toBeNull();
    expect(labelRainRuleFor({})).toBeNull();
    // No EPA number ('N/A' in the catalog): the fertilizer's name; a registered product never matches by name.
    expect(labelRainRuleFor({ epa_reg_number: 'N/A', name: 'LESCO Green Flo Phyte Plus 0-0-26 + Micros Liquid Fertilizer' }).heavyRain.page).toBe(1);
    expect(labelRainRuleFor({ epa_reg_number: null, name: 'LESCO High Manganese Combo AM 1% Mg 5.75% S 3% Fe 4% Mn Chelated Micronutrient Liquid Fertilizer' }).product).toBe('LESCO High Manganese Combo');
    expect(labelRainRuleFor({ epa_reg_number: 'N/A', name: 'LESCO Green Flo 6-0-0 10% Ca' })).toBeNull();
    expect(labelRainRuleFor({ epa_reg_number: '499-561', name: 'Green Flo Phyte Plus' })).toBeNull();
  });
});

describe('the Waves rule of a service (reschedule-rules.js)', () => {
  test('pest outside 2 h, lawn spray 4 h, tree & shrub 3 h, mosquito 2 h; none for granular lawn or interior pest', () => {
    expect(wavesRainRule([PEST])).toEqual({ key: 'pest_exterior', hours: 2 });
    expect(wavesRainRule(['Monthly Lawn Care Service'])).toEqual({ key: 'lawn_spray', hours: 4 });
    expect(wavesRainRule(['Bi-Monthly Tree & Shrub Care Service'])).toEqual({ key: 'tree_shrub_spray', hours: 3 });
    expect(wavesRainRule(['Seasonal Mosquito Control Service'])).toEqual({ key: 'mosquito', hours: 2 });
    expect(wavesRainRule(['Lawn Granular Fertilizer'])).toBeNull();
    expect(wavesRainRule(['Interior Pest Treatment'])).toBeNull();
  });

  test('a product named by two services takes the stricter rule (Codex P2: an add-on\'s own rule)', () => {
    expect(wavesRainRule([PEST, 'Tree & Shrub Care'])).toEqual({ key: 'tree_shrub_spray', hours: 3 });
    expect(wavesRainRule(['Interior Pest Treatment', PEST])).toEqual({ key: 'pest_exterior', hours: 2 });
    expect(wavesRainRule([])).toBeNull();
  });

  test('rain-OK work (rain-fit.js, owner 2026-11-01) adds no rule: Bora-Care, termite foam, palm injection, a bait check', () => {
    expect(wavesRainRule([{ name: 'Bora-Care Termite Treatment', serviceKey: 'bora_care' }])).toBeNull();
    expect(wavesRainRule([{ name: 'Termite Foam Drill Treatment', serviceKey: 'foam_drill' }])).toBeNull();
    expect(wavesRainRule([{ name: 'Palm Injection', serviceKey: 'palm_injection' }])).toBeNull();
    expect(wavesRainRule([{ name: 'Seasonal Mosquito Control Service', serviceKey: 'mosquito_misting_refill' }])).toBeNull();
    // A name with no key takes the word rules; any other catalog key keeps the name rule.
    expect(wavesRainRule(['Termite Bait Station Check'])).toBeNull();
    expect(wavesRainRule([{ name: PEST, serviceKey: 'pest_control_quarterly' }])).toEqual({ key: 'pest_exterior', hours: 2 });
    expect(wavesRainRule([{ name: 'Seasonal Mosquito Control Service', serviceKey: 'mosquito_seasonal' }])).toEqual({ key: 'mosquito', hours: 2 });
    // The exterior pest visit with a rain-OK add-on beside it still takes its own 2 h; the add-on's 3 h Tree & Shrub still wins.
    expect(wavesRainRule([{ name: PEST, serviceKey: 'pest_control_quarterly' }, { name: 'Bora-Care', serviceKey: 'bora_care' }])).toEqual({ key: 'pest_exterior', hours: 2 });
    expect(wavesRainRule([{ name: PEST, serviceKey: 'pest_control_quarterly' }, { name: 'Tree & Shrub Care', serviceKey: 'tree_shrub_care' }])).toEqual({ key: 'tree_shrub_spray', hours: 3 });
  });

  test('the services a rule reads stay names, so label lines (Cyper TC wind) keep matching', () => {
    const rules = rainRulesFor([talak], () => [{ name: 'Termite Treatment', serviceKey: 'termite_liquid' }, 'Tree & Shrub Care']);
    expect(rules.services).toEqual({ t: ['Termite Treatment', 'Tree & Shrub Care'] });
    expect(rules.waves.t).toEqual({ key: 'tree_shrub_spray', hours: 3 });
  });

  test('a card line carries its service\'s key: the visit\'s own, or the add-on its source names', () => {
    const facts = { serviceType: PEST, serviceKey: 'pest_control_quarterly', addons: [{ name: 'Bora-Care', serviceKey: 'bora_care' }, { name: 'Tree & Shrub Care', serviceKey: null }] };
    expect(lineService({}, facts)).toEqual({ name: PEST, serviceKey: 'pest_control_quarterly' });
    expect(lineService({ source: 'Bora-Care' }, facts)).toEqual({ name: 'Bora-Care', serviceKey: 'bora_care' });
    expect(lineService({ source: 'Tree & Shrub Care' }, facts)).toEqual({ name: 'Tree & Shrub Care', serviceKey: null });
    expect(lineService({ source: 'Unlisted Add-on' }, facts)).toBe('Unlisted Add-on');
    expect(lineService({}, { serviceType: PEST })).toEqual({ name: PEST, serviceKey: null });
  });

  test('on a card, a rain-OK visit\'s product carries no Waves rule and a pest visit\'s keeps it', () => {
    const lines = [{ product: alpine }];
    const rulesFor = (facts) => rainRulesFor([alpine], (p) => lines.filter((l) => l.product.id === p.id).map((l) => lineService(l, facts)));
    expect(rulesFor({ serviceType: 'Bora-Care Termite Treatment', serviceKey: 'bora_care' }).waves.a).toBeNull();
    expect(rulesFor({ serviceType: PEST, serviceKey: 'pest_control_quarterly' }).waves.a).toEqual({ key: 'pest_exterior', hours: 2 });
    const viaAddon = { serviceType: PEST, serviceKey: 'pest_control_quarterly', addons: [{ name: 'Bora-Care', serviceKey: 'bora_care' }] };
    expect(rainRulesFor([alpine], () => [lineService({ source: 'Bora-Care' }, viaAddon)]).waves.a).toBeNull();
  });
});

describe('buildSprayCheck with rain rules', () => {
  test('"Do not make applications during rain": the start hour, a caution above 60%, the Warning level above 80%', () => {
    const SPRAY_AROUND = 'Spray before the rain starts, or after it stops.';
    expect(verdict(talak, [60, 0, 0])).toEqual({ productId: 't', verdict: 'ok', reason: null });
    expect(verdict(talak, [61, 0, 0])).toEqual({ productId: 't', verdict: 'caution', reason: '61% chance of rain at 2 PM. No spraying during rain.', kind: 'rain', source: 'label', at: '2 PM', action: SPRAY_AROUND });
    expect(verdict(talak, [81, 0, 0])).toEqual({ productId: 't', verdict: 'caution', reason: '81% chance of rain at 2 PM. No spraying during rain.', kind: 'rain', source: 'label', at: '2 PM', level: 'warning', action: SPRAY_AROUND });
    // Rain at 3 pm is not "during" a 2 pm application, but it is inside the Waves rule's 2 dry hours (step 2).
    expect(verdict(talak, [10, 95, 95])).toMatchObject({ verdict: 'caution', level: 'warning', source: 'Waves rule', reason: '95% chance of rain at 3 PM. Needs 2 hours to dry.', action: 'Skip it today and note why, or plan a re-treat.' });
    expect(verdict(talak, [10, 10, 95]).verdict).toBe('ok');
    // No reading for the start hour is unknown, never a pass.
    expect(verdict(talak, [null, 0, 0])).toEqual({ productId: 't', verdict: 'unknown', reason: 'No rain / rain 2 h forecast', forecastGap: true });
  });

  test('a dust with a "during rain" label gets the start hour only, no Waves dry time', () => {
    const deltaDust = { id: 'd', name: 'Delta Dust', category: 'insecticide', epa_reg_number: '101563-6' };
    expect(verdict(deltaDust, [10, 95, 95]).verdict).toBe('ok');
    expect(verdict(deltaDust, [65, 0, 0])).toMatchObject({ verdict: 'caution', source: 'label' });
    // D-Fense Dust's label adds four hours to dry.
    const dFense = { id: 'f', name: 'D-Fense Dust', category: 'insecticide', epa_reg_number: '53883-283' };
    expect(verdict(dFense, [10, 0, 0, 65, 0])).toMatchObject({ verdict: 'caution', source: 'label advice' });
    expect(verdict(dFense, [10, 0, 0, 0, 65]).verdict).toBe('ok');
  });

  test('a label dry-before-rain advice is a caution, the Warning level above 80%, and a gap in it is not "unknown"', () => {
    expect(verdict(sedgehammer, [0, 0, 0, 65, 0])).toMatchObject({ verdict: 'caution', source: 'Waves rule', reason: '65% chance of rain at 5 PM. Needs 24 hours to dry.', action: 'Spray after the rain, or skip it today and note why.' });
    expect(verdict(sedgehammer, [0, 0, 0, 65, 0])).not.toHaveProperty('level');
    // Label audit 2026-10-30: the label's own dry time warns like the Waves rule does.
    expect(verdict(sedgehammer, [0, 0, 0, 95, 0])).toMatchObject({ verdict: 'caution', level: 'warning', reason: '95% chance of rain at 5 PM. Needs 24 hours to dry.', action: 'Skip it today and note why, or plan a re-treat.' });
    // A label's own hours alone (Demand CS, 4 h): not one hour past them.
    const demand = { id: 'd', name: 'Demand CS', category: 'insecticide', epa_reg_number: '100-1066' };
    expect(verdict(demand, [0, 0, 0, 65, 0])).toMatchObject({ verdict: 'caution', source: 'label advice', reason: '65% chance of rain at 5 PM. Needs 4 hours to dry.' });
    expect(verdict(demand, [0, 0, 0, 0, 95]).verdict).toBe('ok');
    expect(verdict(sedgehammer, [0, null, 0, 0]).verdict).toBe('ok');
  });

  test('label audit 2026-10-30: Merit 2F waters in; a mosquito dunk tablet and a surfactant get no Waves dry time', () => {
    const merit = { id: 'm', name: 'Merit 2F', category: 'insecticide', formulation: 'flowable', rate_unit: 'fl_oz', epa_reg_number: '101563-60', label_verified_at: '2026-01-01' };
    expect(verdict(merit, [95, 95, 95, 95, 95], ['Every 6 Weeks Lawn Care Service'])).toEqual({ productId: 'm', verdict: 'ok', reason: null });
    const dunks = { id: 'k', name: 'Summit Mosquito Dunk Tablets', category: 'mosquito', formulation: 'tablet', application_method: 'spot_treatment', epa_reg_number: '6218-87', label_verified_at: '2026-01-01' };
    expect(verdict(dunks, [95, 95, 95], ['Mosquito Barrier Treatment']).verdict).toBe('ok');
    const nis = { id: 'n', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant', formulation: 'liquid adjuvant', epa_reg_number: 'N/A', label_verified_at: '2026-01-01' };
    expect(verdict(nis, [95, 95, 95], [PEST]).verdict).toBe('ok');
    expect(verdict(nis, [95, 95, 95, 95, 95], ['Monthly Lawn Care Service']).verdict).toBe('ok');
    // A real spray beside them still gets its Waves dry time.
    expect(verdict(alpine, [0, 95], [PEST])).toMatchObject({ verdict: 'caution', level: 'warning', source: 'Waves rule' });
  });

  test('a water-in product and a non-spray get no rain check', () => {
    expect(verdict(heritage, [100, 100, 100, 100])).toEqual({ productId: 'h', verdict: 'ok', reason: null });
    expect(verdict({ id: 'g', name: 'Advion Ant Bait Gel', application_method: 'gel' }, [100, 100]).verdict).toBe('ok');
  });

  test('a tank spray with no label rain rule gets the Waves rule of the service, on the same tiers', () => {
    expect(verdict(alpine, [0, 65, 0])).toMatchObject({ verdict: 'caution', source: 'Waves rule', reason: '65% chance of rain at 3 PM. Needs 2 hours to dry.' });
    expect(verdict(alpine, [0, 85, 0])).toMatchObject({ verdict: 'caution', source: 'Waves rule', reason: '85% chance of rain at 3 PM. Needs 2 hours to dry.' });
    // Outside the service's 2 dry hours.
    expect(verdict(alpine, [0, 0, 95]).verdict).toBe('ok');
    // A service with no rain-free need judges nothing.
    expect(verdict(alpine, [100, 100], ['Interior Pest Treatment']).verdict).toBe('ok');
  });

  test('a catalog rain number uses the same tiers (it held at 50% before)', () => {
    expect(verdict(catalogOnly, [55, 55, 55]).verdict).toBe('ok');
    expect(verdict(catalogOnly, [55, 65, 55])).toMatchObject({ verdict: 'caution', source: 'product limit', reason: '65% chance of rain at 3 PM. Needs 3 hours to dry.' });
    expect(verdict(catalogOnly, [55, 85, 55])).toMatchObject({ verdict: 'caution', source: 'product limit', reason: '85% chance of rain at 3 PM. Needs 3 hours to dry.' });
  });

  test('unverified catalog values are skipped and the Waves rule judges rain instead', () => {
    const unverified = { ...celsius, label_verified_at: null, max_wind_mph: 15 };
    const lawn = ['Monthly Lawn Care Service'];
    expect(verdict(unverified, [0, 0, 0, 0], lawn)).toEqual({ productId: 'c', verdict: 'ok', reason: null });
    // The lawn rule needs 4 hours of forecast: a gap is unknown, never a pass.
    expect(verdict(unverified, [0, 0, 0], lawn)).toEqual({ productId: 'c', verdict: 'unknown', reason: 'No rain 4 h forecast', forecastGap: true });
    expect(verdict(unverified, [0, 0, 0, 65], lawn)).toMatchObject({ verdict: 'caution', source: 'Waves rule' });
  });

  test('wind and temperature are a caution at the start hour and the next one, naming the reading and its hour', () => {
    const windy = { ...catalogOnly, max_wind_mph: 10 };
    const out = buildSprayCheck({ products: [windy], hourly: hours([0, 0, 0], { windMph: 14 }), now: NOW, rainRules: rulesOn([windy], PEST) }).verdicts[0];
    expect(out).toMatchObject({ verdict: 'caution', kind: 'wind', source: 'product limit', reason: '14 mph wind at 2 PM. No spraying above 10 mph.', action: 'Check the wind at the nozzle. Do not spray if it drifts onto beds.' });
    expect(out).not.toHaveProperty('level');
    // Wind past the limit at 4 pm is past the tech's two hours on site.
    const later = hours([0, 0, 0, 0]).map((h, i) => (i === 2 ? { ...h, windMph: 20 } : h));
    expect(buildSprayCheck({ products: [windy], hourly: later, now: NOW, rainRules: rulesOn([windy], PEST) }).verdicts[0].verdict).toBe('ok');
    // A catalog maximum with no label heat line names its own limit.
    const cooled = { id: 'k', name: 'Catalog Limit Spray', category: 'herbicide', max_temp_f: 95, label_verified_at: '2026-05-28' };
    expect(buildSprayCheck({ products: [cooled], hourly: hours([0, 0, 0, 0], { temperatureF: 97 }), now: NOW, rainRules: rulesOn([cooled], PEST) }).verdicts[0])
      .toMatchObject({ verdict: 'caution', kind: 'temperature', source: 'product limit', reason: '97°F at 2 PM. No spraying above 95°F.' });
    // One hour of the window has no reading: the known breach is still said, not "unknown".
    const gappy = hours([0, 0, 0], { windMph: 14 }).map((h, i) => (i === 1 ? { ...h, windMph: null } : h));
    expect(buildSprayCheck({ products: [windy], hourly: gappy, now: NOW, rainRules: rulesOn([windy], PEST) }).verdicts[0]).toMatchObject({ verdict: 'caution', kind: 'wind' });
  });

  test('a mid-hour start reads the hour it starts in and the next one, never a third (pre-push audit P1)', () => {
    const windy = { ...catalogOnly, max_wind_mph: 15 };
    const at201 = new Date(NOW.getTime() + 60000); // 2:01 pm ET
    const rows = (winds) => winds.map((windMph, i) => ({ startTime: new Date(NOW.getTime() + i * 3600000).toISOString(), temperatureF: 85, windMph, rainChance: 0 }));
    const judgeAt = (hourly) => buildSprayCheck({ products: [windy], hourly, now: at201, rainRules: rulesOn([windy], PEST) }).verdicts[0];
    // Wind at 4 pm only: outside the 2 pm and 3 pm periods.
    expect(judgeAt(rows([5, 5, 20, 5])).verdict).toBe('ok');
    expect(judgeAt(rows([5, 20, 5, 5]))).toMatchObject({ verdict: 'caution', reason: '20 mph wind at 3 PM. No spraying above 15 mph.' });
    // The 2 pm and 3 pm periods are enough; no 4 pm row is needed (Celsius's 3 h rain window is, so it reads 3 rows).
    expect(buildSprayCheck({ products: [{ id: 'w', name: 'Wind Only Spray', category: 'herbicide', max_wind_mph: 15, label_verified_at: '2026-05-28' }],
      hourly: rows([5, 5]), now: at201, rainRules: rulesOn([], 'Interior Pest Treatment') }).verdicts[0].verdict).toBe('ok');
  });

  test('Celsius heat: the label line (no surfactant above 90°F) is a caution with its action, and replaces the catalog 95°F', () => {
    const hotCelsius = { ...celsius, max_temp_f: 95, min_temp_f: 50 };
    const at = (temps) => buildSprayCheck({ products: [hotCelsius], hourly: hours([0, 0, 0, 0]).map((h, i) => ({ ...h, temperatureF: temps[i] ?? 85 })), now: NOW, rainRules: rulesOn([hotCelsius], PEST) }).verdicts[0];
    expect(at([88, 90, 99])).toEqual({ productId: 'c', verdict: 'ok', reason: null });
    expect(at([88, 92])).toEqual({
      productId: 'c', verdict: 'caution', reason: '92°F at 3 PM. No surfactant above 90°F.', kind: 'temperature', source: 'label', at: null,
      action: 'Leave the NIS out of the tank. Spot sprays on St. Augustine may slow its growth for a while (label).',
    });
    // Above the catalog's 95°F too: one line, the label's.
    expect(at([97]).reason).toBe('97°F at 2 PM. No surfactant above 90°F.');
    // The catalog minimum still names its own limit.
    expect(at([45]).reason).toBe('45°F at 2 PM. No spraying below 50°F.');
  });

  test('label wind lines (owner 2026-10-30): each label\'s own number, at the start hour and the next one', () => {
    const WIND_ACTION = 'Check the wind at the nozzle. Do not spray if it drifts onto beds.';
    const windAt = (product, winds, services) => buildSprayCheck({
      products: [product], hourly: hours([0, 0, 0, 0, 0]).map((h, i) => ({ ...h, windMph: winds[i] ?? 5 })), now: NOW, rainRules: rulesOn([product], ...services),
    }).verdicts[0];
    const LAWN = ['Every 6 Weeks Lawn Care Service'];
    const artavia = { id: 'v', name: 'Artavia 2 SC (Azoxy)', category: 'fungicide', formulation: 'SC', epa_reg_number: '91234-74' };
    expect(windAt(artavia, [15, 15], LAWN).verdict).toBe('ok');
    expect(windAt(artavia, [12, 16], LAWN)).toEqual({
      productId: 'v', verdict: 'caution', reason: '16 mph wind at 3 PM. No spraying above 15 mph.', kind: 'wind', source: 'label', at: null, action: WIND_ACTION,
    });
    // 4 pm is past the tech's two hours on site.
    expect(windAt(artavia, [5, 5, 25], LAWN).verdict).toBe('ok');
    // Scion's line is "15 mph or greater".
    const scion = { id: 'n', name: 'Scion Insecticide', category: 'insecticide', formulation: 'CS', epa_reg_number: '101563-363' };
    expect(windAt(scion, [15], ['Mosquito Barrier Treatment'])).toMatchObject({ verdict: 'caution', reason: '15 mph wind at 2 PM. No broadcast spraying at 15 mph or more.' });
    // Cyper TC's 10 mph line is for on-grade termite sprays: none on a pest visit, a caution on a termite visit.
    const cyper = { id: 'y', name: 'Cyper TC', category: 'insecticide', formulation: 'EC', epa_reg_number: '53883-92' };
    expect(windAt(cyper, [14, 14], [PEST]).verdict).toBe('ok');
    expect(windAt(cyper, [14, 14], ['Termite Treatment'])).toMatchObject({ verdict: 'caution', kind: 'wind', reason: '14 mph wind at 2 PM. No on-grade spraying above 10 mph.' });
    // LESCO Crosscheck Plus has a line for each use: 10 mph for on-grade termite work (page 32), 15 mph for the rest (page 5).
    const crosscheck = { id: 'x', name: 'LESCO Crosscheck Plus', category: 'insecticide', formulation: 'SC', epa_reg_number: '10404-120' };
    expect(windAt(crosscheck, [12, 12], ['Slab Pre-Treat Termite Service'])).toMatchObject({ verdict: 'caution', kind: 'wind', reason: '12 mph wind at 2 PM. No on-grade spraying above 10 mph.' });
    expect(windAt(crosscheck, [12, 12], [PEST]).verdict).toBe('ok');
    expect(windAt(crosscheck, [16], [PEST])).toMatchObject({ verdict: 'caution', kind: 'wind', reason: '16 mph wind at 2 PM. No spraying above 15 mph.' });
    // A catalog wind limit as well: one line, the label's.
    const bifen = { id: 'b', name: 'Bifen XTS', category: 'insecticide', formulation: 'EC', epa_reg_number: '53883-189', max_wind_mph: 15, label_verified_at: '2026-05-28' };
    expect(windAt(bifen, [18], [PEST]).reason).toBe('18 mph wind at 2 PM. No spraying above 10 mph.');
  });

  // Owner 2026-12-30: the missing limits, the 85°F lines and his 24-hour rain rule. "They would still only warn."
  describe('label audit 2026-12-30', () => {
    const LAWN = 'Every 6 Weeks Lawn Care Service';
    const spray = (epa, extra) => ({ id: epa, name: 'Product', category: 'herbicide', epa_reg_number: epa, ...extra });
    const judge = (product, { rainAt, ...extra } = {}) => buildSprayCheck({
      products: [product], hourly: hours(Array.from({ length: 50 }, (_, i) => (i === rainAt ? 70 : 0)), { temperatureF: 75, windMph: 5, ...extra }), now: NOW, rainRules: rulesOn([product], LAWN),
    }).verdicts[0];

    test.each([
      ['Atrazine 4L', '19713-11', 10], ['MSM 60DF', '53883-430', 10], ['Sertay', '91234-120', 10], ['Avenue South', '2217-996', 10], ['Zylam', '2217-937', 10], ['Specticle FLO', '101563-207', 10],
      ['Strobe 50WG', '53883-343', 15], ['Xonerate', '101563-365', 15], ['PPZ 14.3', '53883-363', 15], ['Mainspring', '100-1543', 15],
    ])('%s (%s) warns above %i mph', (_name, epa, mph) => {
      expect(judge(spray(epa), { windMph: mph }).verdict).toBe('ok');
      expect(judge(spray(epa), { windMph: mph + 1 })).toMatchObject({ verdict: 'caution', kind: 'wind' });
    });

    test.each(['19713-11', '279-3295', '101563-284', '101563-315', '279-3383', '89442-36'])('%s warns at 85°F and up', (epa) => {
      expect(judge(spray(epa), { temperatureF: 84 }).verdict).toBe('ok');
      expect(judge(spray(epa), { temperatureF: 85 })).toMatchObject({ verdict: 'caution', kind: 'temperature', source: 'Waves rule', reason: '85°F at 2 PM. Only under 85°F.' });
    });

    test.each(['101563-141', '432-1507', '59639-226', '2217-1031', '279-3295', '81880-24', '81880-1-10163', '89442-34', '91234-31', '91234-120', '10404-43', '100-1658', '100-1084', '91234-309', '89442-36', '2217-996', '101563-365'])(
      '%s: a sprayed weed killer looks 24 hours ahead for rain', (epa) => {
        expect(judge(spray(epa), { rainAt: 20 })).toMatchObject({ verdict: 'caution', kind: 'rain', source: 'Waves rule', reason: '70% chance of rain at 10 AM tomorrow. Needs 24 hours to dry.' });
        expect(judge(spray(epa), { rainAt: 30 }).verdict).toBe('ok');
      },
    );

    test('no forecast for the near hours is still unknown, never a pass', () => {
      const row = spray('59639-226');
      expect(buildSprayCheck({ products: [row], hourly: hours([0, 0, 0], { temperatureF: 75 }), now: NOW, rainRules: rulesOn([row], LAWN) }).verdicts[0]).toMatchObject({ verdict: 'unknown', forecastGap: true });
    });

    test('a shorter catalog number does not shorten the 24 hours', () => {
      const row = spray('101563-141', { rain_free_hours: 4, label_verified_at: '2026-05-28' });
      expect(judge(row, { rainAt: 2 }).reason).toBe('70% chance of rain at 4 PM. Needs 24 hours to dry.');
    });

    test('atrazine and MSM look 48 hours ahead, their labels; Extinguish Plus 24', () => {
      for (const epa of ['19713-11', '53883-430']) expect(judge(spray(epa), { rainAt: 40 })).toMatchObject({ source: 'label advice', reason: expect.stringMatching(/Needs 48 hours to dry\.$/) });
      expect(judge(spray('2724-496', { category: 'insecticide' }), { rainAt: 20 }).reason).toMatch(/Needs 24 hours to dry\.$/);
    });

    test('Avenue South: no broadcast spraying on St. Augustine below 50°F', () => {
      expect(judge(spray('2217-996'), { temperatureF: 50 }).verdict).toBe('ok');
      expect(judge(spray('2217-996'), { temperatureF: 48 }).reason).toBe('48°F at 2 PM. No broadcast spraying on St. Augustine below 50°F.');
    });

    test('Velista looks 48 hours ahead, its label', () => {
      const velista = spray('100-1534', { category: 'fungicide' });
      expect(judge(velista, { rainAt: 40 })).toMatchObject({ verdict: 'caution', kind: 'rain', source: 'label advice', reason: expect.stringMatching(/Needs 48 hours to dry\.$/) });
      expect(judge(velista, { rainAt: 49 }).verdict).toBe('ok');
    });

    describe('TriStar: 12 hours for a bark spray, the Waves 3 for a leaf spray', () => {
      const tristar = { id: 'ts', name: 'TriStar 8.5 SL Insecticide', category: 'insecticide', formulation: 'SL', epa_reg_number: '8033-106-1001' };
      const at = (pops) => buildSprayCheck({ products: [tristar], hourly: hours(Array.from({ length: 14 }, (_, i) => pops[i] || 0), { temperatureF: 75 }), now: NOW, rainRules: rulesOn([tristar], 'Tree & Shrub Care') }).verdicts[0];
      const BARK_ONLY = { verdict: 'caution', source: 'label advice', action: 'A leaf spray is fine. Do a bark spray on a drier day.' };

      test('rain after the leaf spray is dry is about bark sprays only, never the Warning level', () => {
        expect(at({ 8: 70 })).toMatchObject({ ...BARK_ONLY, reason: '70% chance of rain at 10 PM. Bark sprays need 12 hours to dry.' });
        expect(at({ 8: 95 })).toMatchObject(BARK_ONLY);
        expect(at({ 8: 95 })).not.toHaveProperty('level');
        expect(at({ 12: 95 }).verdict).toBe('ok');
      });

      test('rain inside the 3 hours says both, and a likelier rain later does not hide it', () => {
        const reason = '65% chance of rain at 4 PM. Needs 3 hours to dry. Bark sprays need 12 hours to dry.';
        expect(at({ 2: 65 })).toMatchObject({ source: 'Waves rule', reason });
        expect(at({ 2: 65, 8: 95 })).toMatchObject({ source: 'Waves rule', reason });
        expect(at({ 2: 90 })).toMatchObject({ level: 'warning', source: 'Waves rule' });
      });
    });

    test('a pre-emergent gets no 24-hour rule: rain waters it in', () => {
      expect(judge(spray('53883-379'), { rainAt: 5 }).verdict).toBe('ok');
    });

    test('auto-dispatch reads none of it: a visit\'s start time does not change', () => {
      const { productDryHours } = require('../services/auto-dispatch/dry-time');
      for (const epa of ['101563-141', '59639-226', '19713-11', '53883-430', '100-1534', '8033-106-1001']) expect(productDryHours(spray(epa), 4)).toBe(4);
    });
  });

  // The label audit of 2026-12-26 (owner: put the missing limits in; "these are only warnings for the tech, right?").
  describe('label audit 2026-12-26', () => {
    const LAWN = 'Every 6 Weeks Lawn Care Service';
    const judge = (product, { pops = [0, 0, 0, 0, 0], service = PEST, ...extra } = {}) => buildSprayCheck({
      products: [product], hourly: hours(pops, extra), now: NOW, rainRules: rulesOn([product], service),
    }).verdicts[0];
    const spray = (name, epa) => ({ id: epa, name, category: 'herbicide', epa_reg_number: epa });

    test('Celsius warns above 10 mph, the label number, whatever the catalog says', () => {
      const row = { ...celsius, max_wind_mph: 15 };
      expect(judge(row, { service: LAWN, windMph: 10 }).verdict).toBe('ok');
      expect(judge(row, { service: LAWN, windMph: 12 })).toMatchObject({ verdict: 'caution', kind: 'wind', reason: '12 mph wind at 2 PM. No spraying above 10 mph.' });
    });

    test.each([['Certainty', '59639-226'], ['Drive XLR8', '7969-272'], ['Dismiss NXT', '101563-315'], ['SpeedZone Southern', '2217-1031'], ['Recognition', '100-1658']])('%s warns above 10 mph', (name, epa) => {
      expect(judge(spray(name, epa), { service: LAWN, windMph: 11, temperatureF: 80 })).toMatchObject({ verdict: 'caution', kind: 'wind' });
    });

    test.each([['Suspend Polyzone', '101563-143'], ['Cyzmic CS', '53883-389'], ['Adjourn SC', '91234-243'], ['Bifen I/T', '53883-118']])('%s reads its own 4 dry hours, not the 2 h Waves rule', (name, epa) => {
      expect(judge(spray(name, epa), { pops: [0, 0, 0, 70, 0] })).toMatchObject({ verdict: 'caution', reason: '70% chance of rain at 5 PM. Needs 4 hours to dry.' });
    });

    test('Bifen I/T: 10 mph on a mosquito visit, 15 mph on the rest', () => {
      const bifen = spray('Bifen I/T', '53883-118');
      expect(judge(bifen, { windMph: 12, service: 'Mosquito Barrier Treatment' }).verdict).toBe('caution');
      expect(judge(bifen, { windMph: 12 }).verdict).toBe('ok');
    });

    test('Advion granules say to use dry grass', () => {
      expect(judge({ ...spray('Advion Insect Granule', '100-1483'), application_method: 'granular' }, { pops: [70, 0, 0, 0, 0] }).reason).toBe('70% chance of rain at 2 PM. Put it on dry grass.');
    });

    test('no product on the list ever holds, at 100% rain, 40 mph and 110°F', () => {
      const products = Object.entries(LABEL_RAIN_RULES).map(([epa, rule]) => spray(rule.product, epa));
      const all = buildSprayCheck({ products, hourly: hours(Array(26).fill(100), { windMph: 40, temperatureF: 110, shortForecast: 'Thunderstorms' }), now: NOW, rainRules: rulesOn(products, PEST) });
      expect(all.hold).toBe(false);
      expect(all.verdicts.filter((v) => !['caution', 'ok'].includes(v.verdict))).toEqual([]);
    });
  });

  // Owner 2026-12-26: "shouldn't these have some consistency?" One wording for every warning, on the card and the phone.
  test('rain past midnight says tomorrow', () => {
    const blindside = { id: 'b', name: 'Blindside Herbicide', category: 'herbicide', epa_reg_number: '101563-327' };
    const pops = Array(24).fill(0); pops[20] = 75; // 10 AM the next day
    expect(verdict(blindside, pops).reason).toBe('75% chance of rain at 10 AM tomorrow. Needs 24 hours to dry.');
  });

  test('longestDryNeed: the most hours on the visit, by the check\'s own rules; none for inside work', () => {
    const suspend = { id: 'z', name: 'Suspend Polyzone', category: 'insecticide', epa_reg_number: '101563-143' };
    const need = (products, service = PEST) => jobCard.longestDryNeed(products, { rainRules: rulesOn(products, service) });
    expect(need([alpine])).toEqual({ hours: 2, product: 'Alpine WSG' });
    expect(need([alpine, suspend])).toEqual({ hours: 4, product: 'Suspend Polyzone' });
    expect(need([catalogOnly])).toEqual({ hours: 3, product: 'Catalog Limit Herbicide' });
    expect(need([heritage])).toBeNull();
    expect(need([suspend], { name: 'Cockroach Control Service', serviceKey: 'cockroach_control' })).toBeNull();
  });

  test('a product under either EPA number of its registration reads one rule, and Talak has its on-grade termite line', () => {
    const at = (epa, windMph, service = 'Every 6 Weeks Lawn Care Service') => {
      const product = { id: 'x', name: 'Spray', category: 'herbicide', formulation: 'SC', epa_reg_number: epa };
      return buildSprayCheck({ products: [product], hourly: hours([0, 0, 0, 0, 0], { windMph, temperatureF: 80 }), now: NOW, rainRules: rulesOn([product], service) }).verdicts[0].verdict;
    };
    const ten = ['101563-141', '432-1507', '101563-327', '279-3411', '279-3295', '101563-284', '101563-315', '279-3383', '101563-142', '432-1513', '101563-196', '432-1591'];
    expect(ten.filter((epa) => at(epa, 11) !== 'caution' || at(epa, 10) !== 'ok')).toEqual([]);
    expect(['101563-143', '432-1514'].filter((epa) => at(epa, 16) !== 'caution' || at(epa, 15) !== 'ok')).toEqual([]);
    expect(['101563-363', '279-3612'].filter((epa) => at(epa, 15) !== 'caution' || at(epa, 14) !== 'ok')).toEqual([]);
    expect([at('91234-145', 12, 'Termite Treatment'), at('91234-145', 12, PEST)]).toEqual(['caution', 'ok']);
  });

  test('Topchoice keeps its near-water wind line under the EPA number on the bag, 101563-36', () => {
    expect(labelRainRuleFor({ epa_reg_number: '101563-36' })).toMatchObject({ product: 'Topchoice', wind: { mph: 10, text: 'not near water above 10 mph' } });
  });

  test('Fludioxonil wind: the near-water line', () => {
    const flud = { id: 'f', name: 'Fludioxonil SC Fungicide', category: 'fungicide', epa_reg_number: '42750-255' };
    const at = (windMph) => buildSprayCheck({ products: [flud], hourly: hours([0, 0, 0, 0, 0], { windMph }), now: NOW, rainRules: rulesOn([flud], 'Every 6 Weeks Lawn Care Service') }).verdicts[0];
    expect(at(10).verdict).toBe('ok');
    expect(at(14)).toMatchObject({ verdict: 'caution', kind: 'wind', reason: '14 mph wind at 2 PM. No spraying near water above 10 mph.' });
  });

  test('Empero: its own label says 15 mph, where SedgeHammer says 10', () => {
    const empero = { id: 'e', name: 'Empero Herbicide', category: 'herbicide', epa_reg_number: '91234-31' };
    const at = (windMph) => buildSprayCheck({ products: [empero], hourly: hours([0, 0, 0, 0, 0], { windMph }), now: NOW, rainRules: rulesOn([empero], PEST) }).verdicts[0];
    expect(at(14).verdict).toBe('ok');
    expect(at(16)).toMatchObject({ verdict: 'caution', kind: 'wind' });
  });

  test('Halo heat: no tank mix above 92°F', () => {
    const halo = { id: 'h', name: 'Halo 75WDG Select', category: 'herbicide', epa_reg_number: '89442-34' };
    const at = (temps) => buildSprayCheck({ products: [halo], hourly: hours([0, 0, 0, 0, 0]).map((h, i) => ({ ...h, temperatureF: temps[i] ?? 85 })), now: NOW, rainRules: rulesOn([halo], PEST) }).verdicts[0];
    expect(at([88, 92]).verdict).toBe('ok');
    // Afternoon hours missing: the day's high is unknown, unless a known hour is already past the line.
    const short = (temps) => buildSprayCheck({ products: [halo], hourly: hours(temps.map(() => 0)).map((h, i) => ({ ...h, temperatureF: temps[i] })), now: NOW, rainRules: rulesOn([halo], PEST) }).verdicts[0];
    expect(short([80, 82])).toMatchObject({ verdict: 'unknown', forecastGap: true });
    expect(short([80, 94]).verdict).toBe('caution');
    // The label names the day's high, so an hour after the visit counts.
    expect(at([80, 82, 88, 95])).toMatchObject({ verdict: 'caution', reason: '95°F at 5 PM. No tank mix above 92°F.' });
    expect(at([88, 94])).toMatchObject({ verdict: 'caution', kind: 'temperature', source: 'label', reason: '94°F at 3 PM. No tank mix above 92°F.' });
    // Heat and wind together: both are named, and the action never says to spray.
    const both = buildSprayCheck({ products: [halo], hourly: hours([0, 0, 0, 0, 0], { temperatureF: 95, windMph: 15 }), now: NOW, rainRules: rulesOn([halo], PEST) }).verdicts[0];
    expect(both.reason).toMatch(/No tank mix above 92°F\. .*No spraying above 10 mph\./);
    expect(both.action).not.toMatch(/spray it/i);
  });

  test('fertilizer lines (owner 2026-10-30): heavy rain is the start hour\'s storm words on the same odds tiers; Green Flo heat', () => {
    const STORM = 'Apply it after the storm passes, or on another day.';
    const LAWN = ['Every 6 Weeks Lawn Care Service'];
    const greenFlo = { id: 'g', name: 'LESCO Green Flo Phyte Plus 0-0-26 + Micros Liquid Fertilizer', category: 'fertilizer', formulation: 'liquid', epa_reg_number: 'N/A', label_verified_at: '2026-01-01' };
    const dimension = { id: 'd', name: 'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer', category: 'herbicide', formulation: 'granular', epa_reg_number: '10404-87' };
    const storm = (product, pop, words) => buildSprayCheck({
      products: [product], hourly: hours([pop, 0, 0, 0, 0]).map((h, i) => (i === 0 ? { ...h, shortForecast: words } : h)), now: NOW, rainRules: rulesOn([product], ...LAWN),
    }).verdicts[0];
    expect(storm(greenFlo, 70, 'Showers And Thunderstorms Likely')).toEqual({
      productId: 'g', verdict: 'caution', reason: '70% chance of rain at 2 PM. Do not apply before heavy rain.', kind: 'rain', source: 'label', at: '2 PM', action: STORM,
    });
    expect(storm(greenFlo, 85, 'Thunderstorms')).toMatchObject({ verdict: 'caution', level: 'warning', source: 'label', action: STORM });
    expect(storm(greenFlo, 60, 'Chance Showers And Thunderstorms').verdict).toBe('ok');
    // Showers with no storm word are not heavy rain: the lawn Waves rule says it instead.
    expect(storm(greenFlo, 70, 'Rain Showers Likely')).toMatchObject({ verdict: 'caution', source: 'Waves rule' });
    // A water-in granule gets this line only. The backup forecast has no words: no line, and not "unknown".
    expect(storm(dimension, 70, 'Heavy Rain')).toMatchObject({ verdict: 'caution', source: 'label', action: STORM });
    expect(storm(dimension, 95, null)).toEqual({ productId: 'd', verdict: 'ok', reason: null });
    // Green Flo's label: not on foliage above 90°F.
    const hot = buildSprayCheck({ products: [greenFlo], hourly: hours([0, 0, 0, 0, 0]).map((h, i) => ({ ...h, temperatureF: i === 1 ? 92 : 88 })), now: NOW, rainRules: rulesOn([greenFlo], ...LAWN) }).verdicts[0];
    expect(hot).toEqual({
      productId: 'g', verdict: 'caution', reason: '92°F at 3 PM. No spraying on leaves above 90°F.', kind: 'temperature', source: 'label', at: null, action: 'Spray it in a cooler hour, or on another day.',
    });
  });

  test('a reviewed label with only conditional restrictions stays unknown when nothing else applies', () => {
    // An approved review (GATE_LABEL_PIPELINE) whose four facts are conditional: no numeric limit, unresolved.
    const conditional = { status: 'conditional', value: null, quote: 'Do not apply if rain is expected (sites vary).', page: 3, note: 'Site-specific.' };
    const snapshotOf = (p) => Object.fromEntries(['name', 'epa_reg_number', 'formulation', 'min_temp_f', 'max_temp_f', 'max_wind_mph', 'rainfast_minutes', 'rain_free_hours']
      .map((k) => [k, p[k] == null ? null : String(p[k])]));
    const granule = { id: 'r', name: 'Reviewed Granule G', epa_reg_number: '999-1', application_method: 'granular' };
    const reviewed = { ...granule, label_weather_review: { active: { status: 'approved', productSnapshot: snapshotOf(granule),
      facts: { minTempF: conditional, maxTempF: conditional, maxWindMph: conditional, rainFreeHours: conditional } } } };
    process.env.GATE_LABEL_PIPELINE = 'true';
    try {
      const out = buildSprayCheck({ products: [reviewed], hourly: hours([0, 0, 0, 0]), now: NOW, rainRules: rulesOn([reviewed], PEST), labelSources: { r: 'current' } }).verdicts[0];
      expect(out).toEqual({ productId: 'r', verdict: 'unknown', reason: 'Conditional label restrictions need review' });
    } finally { delete process.env.GATE_LABEL_PIPELINE; }
  });

  test('no forecast at all is unknown for a product with a rule, and nothing to judge stays ok', () => {
    expect(buildSprayCheck({ products: [talak, heritage], hourly: null, now: NOW, rainRules: rulesOn([talak, heritage], PEST) }).verdicts)
      .toEqual([{ productId: 't', verdict: 'unknown', reason: 'No forecast', forecastGap: true }, { productId: 'h', verdict: 'ok', reason: null }]);
  });

  test('the check says the rain rules ran, and they never hold', () => {
    expect(check([talak], [0]).rainRules).toBe(true);
    expect(check([talak, alpine, celsius], [100, 100, 100, 100]).hold).toBe(false);
  });
});

// Owner 2026-12-24: "wind caution doesn't apply to inside work", and flea "goes along with the cockroach".
describe('inside work gets no wind or rain caution', () => {
  const tekko = { id: 'k', name: 'Tekko Pro IGR', category: 'insecticide', epa_reg_number: '53883-335' };
  const stormy = (product, services, extra = {}) => buildSprayCheck({
    products: [product], hourly: hours([95, 95, 95, 95, 95], { windMph: 22, ...extra }), now: NOW, rainRules: rulesOn([product], ...services),
  }).verdicts[0];
  const OK = { productId: 'k', verdict: 'ok', reason: null };
  const quarterly = { name: PEST, serviceKey: 'pest_general_quarterly' };
  const flea = { name: 'Flea Control Service', serviceKey: 'flea_tick' };

  test.each([
    ['Cockroach Treatment Service', 'cockroach_control'], ['German Roach Treatment', 'german_roach'],
    ['Bed Bug Treatment Service', 'bed_bug_treatment'], ['Rodent Trapping Service', 'rodent_trapping'],
    ['Flea Control Service', 'flea_tick'], ['Flea Control Service', null], ['Cockroach Treatment Service', null],
  ])('%s (%s)', (name, serviceKey) => {
    expect(stormy(tekko, [{ name, serviceKey }])).toEqual(OK);
  });

  test.each([
    [PEST, 'pest_general_quarterly'], ['Pest Re-Service', 'pest_re_service'], ['One-Time Pest Control Service', 'one_time_pest_control'],
    ['Lawn Re-Service', 'lawn_re_service'], ['Every 6 Weeks Lawn Care Service', 'lawn_care_6week'], ['One-Time Lawn Care', 'lawn_care_one_time'],
    ['Tree & Shrub Care', 'tree_shrub_program'], ['Mosquito Control', 'mosquito_monthly'], ['Tick Control Service', 'tick_control'],
    ['Palmetto Roach Knockdown', 'palmetto_roach_knockdown'], ['Appointment', 'general_appointment'], ['Flea & Tick Yard Treatment', null],
  ])('%s (%s) keeps both', (name, serviceKey) => {
    const { verdict: v, reason } = stormy(tekko, [{ name, serviceKey }]);
    expect(v).toBe('caution');
    expect(reason).toContain('22 mph wind');
    expect(reason).toContain('95% chance of rain');
  });

  // Owner 2026-12-24: "termite trenching, you have to worry about rain. Wind you really don't need to"; bait stations the same.
  test.each(['termite_trenching', 'termite_liquid', 'termite_bait', 'termite_monitoring'])('%s keeps rain and drops wind', (serviceKey) => {
    const { verdict: v, reason } = stormy(tekko, [{ name: 'Termite Service', serviceKey }]);
    expect(v).toBe('caution');
    expect(reason).toContain('95% chance of rain');
    expect(reason).not.toContain('wind');
  });

  test('a slab pre-treat, and trenching beside a pest visit using the same product, keep wind', () => {
    const trench = { name: 'Termite Trenching', serviceKey: 'termite_trenching' };
    expect(stormy(tekko, [{ name: 'Slab Pre-Treat Termite Service', serviceKey: 'termite_slab_pretreat' }]).reason).toContain('22 mph wind');
    expect(stormy(tekko, [trench, quarterly]).reason).toContain('22 mph wind');
    expect(stormy(tekko, [trench, flea]).reason).not.toContain('wind');
  });

  test('one outdoor service that uses the product keeps the caution; no known service keeps it too', () => {
    expect(stormy(tekko, [flea, quarterly]).verdict).toBe('caution');
    expect(stormy(tekko, []).verdict).toBe('caution');
  });

  test('a missing forecast is not "unknown" for inside work, and a temperature limit is still judged', () => {
    expect(buildSprayCheck({ products: [tekko], hourly: null, now: NOW, rainRules: rulesOn([tekko], flea) }).verdicts[0]).toEqual(OK);
    const limited = { ...tekko, max_temp_f: 90, max_wind_mph: 10, rainfast_minutes: 60, label_verified_at: '2026-05-28' };
    expect(stormy(limited, [flea], { temperatureF: 97 })).toMatchObject({ verdict: 'caution', kind: 'temperature', reason: '97°F at 2 PM. No spraying above 90°F.' });
  });
});

describe('the Dispatch weather chip', () => {
  const chip = (products, pops, isToday = true) => weatherIssue(check(products, pops), isToday);

  test('the chip names the caution, its level and the product, and is never a hold', () => {
    expect(chip([talak], [85, 0])).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain very likely 2 PM', words: '85% chance of rain at 2 PM. No spraying during rain.' });
    expect(chip([talak], [65, 0])).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain likely 2 PM' });
    expect(chip([alpine], [0, 85])).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain warning' });
    expect(chip([alpine], [0, 65])).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain caution' });
    expect(chip([sedgehammer], [0, 0, 95])).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain warning' });
    expect(chip([sedgehammer], [0, 0, 70])).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain caution' });
    expect(chip([celsius], [0, 85, 0])).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain warning' });
    // The product goes on the chip, and a Warning beats an earlier product's caution.
    const names = new Map([['t', 'Atticus Talak 7.9 F'], ['s', 'Sedgehammer Plus']]);
    // Talak: 65% at the start (a caution); Sedgehammer: 85% at 5 pm, inside its 4 h (a Warning).
    expect(weatherIssue(check([talak, sedgehammer], [65, 0, 0, 85]), true, names)).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain warning · Sedgehammer Plus' });
    const windy = { ...catalogOnly, max_wind_mph: 10 };
    const hot = { ...celsius, max_temp_f: 95 };
    expect(weatherIssue(buildSprayCheck({ products: [windy], hourly: hours([0, 0, 0], { windMph: 14 }), now: NOW, rainRules: rulesOn([windy], PEST) }), true))
      .toMatchObject({ kind: 'weather', status: 'caution', label: 'Wind caution' });
    expect(weatherIssue(buildSprayCheck({ products: [windy], hourly: hours([0, 0, 0], { windMph: 14 }), now: NOW, rainRules: rulesOn([windy], PEST) }), true, new Map([['c', 'Celsius WG']])))
      .toMatchObject({ kind: 'weather', status: 'caution', label: 'Wind caution · Celsius WG' });
    expect(weatherIssue(buildSprayCheck({ products: [hot], hourly: hours([0, 0, 0], { temperatureF: 97 }), now: NOW, rainRules: rulesOn([hot], PEST) }), true))
      .toMatchObject({ kind: 'weather', status: 'caution', label: 'Temperature caution' });
    expect(chip([talak, alpine], [10, 10])).toBeNull();
  });

  test('every product with a caution goes along, each with its own words, and none that is within its limit', () => {
    const blindside = { id: 'b', name: 'Blindside Herbicide', category: 'herbicide', epa_reg_number: '101563-327' };
    const artavia = { id: 'v', name: 'Artavia 2 SC', category: 'fungicide', epa_reg_number: '91234-74' };
    const products = [artavia, celsius, blindside];
    const names = new Map(products.map((p) => [p.id, p.name]));
    const at = (windMph) => weatherIssue(buildSprayCheck({ products, hourly: hours(Array(26).fill(0), { windMph }), now: NOW, rainRules: rulesOn(products, 'Every 6 Weeks Lawn Care Service') }), true, names);
    const ten = (mph) => `${mph} mph wind at 2 PM. No spraying above 10 mph.`;
    expect(at(12)).toMatchObject({ label: 'Wind caution · Celsius WG, Blindside Herbicide', words: ten(12), several: [{ product: 'Celsius WG', words: ten(12) }, { product: 'Blindside Herbicide', words: ten(12) }] });
    expect(at(16).several).toEqual([
      { product: 'Artavia 2 SC', words: '16 mph wind at 2 PM. No spraying above 15 mph.' }, { product: 'Celsius WG', words: ten(16) }, { product: 'Blindside Herbicide', words: ten(16) },
    ]);
    expect(at(10)).toBeNull();
  });

  test('a caution comes before "Weather unknown" (a missing forecast), and other days say nothing', () => {
    // Talak has no start-hour reading (unknown); Sedgehammer's rain is still said.
    expect(chip([talak, sedgehammer], [null, 0, 70])).toMatchObject({ kind: 'weather', status: 'caution', label: 'Rain caution' });
    expect(chip([talak], [null])).toEqual({ kind: 'weather', status: 'unknown', label: 'Weather unknown' });
    expect(chip([talak], [null], false)).toBeNull();
  });
});

describe('the tank search follows the same rule', () => {
  const product = { ...talak, id: 'p1', default_rate: '1', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
  const visit = { customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'Quarterly Pest Control', window_start: '14:00', latitude: 27.4, longitude: -82.5 };
  let tables;
  beforeEach(() => { tables = { scheduled_services: [visit], products_catalog: [product], equipment_calibrations: [], scheduled_service_addons: [] }; });
  const dbh = (table) => {
    const rows = tables[String(table).split(' as ')[0]] ?? [];
    const chain = {};
    for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereNotNull', 'select', 'orderByRaw', 'orderBy', 'modify']) chain[m] = () => chain;
    chain.first = async () => rows[0] ?? null;
    chain.catch = (fn) => Promise.resolve(rows).catch(fn);
    chain.then = (res, rej) => Promise.resolve(rows).then(res, rej);
    return chain;
  };
  dbh.raw = (sql) => sql;
  const mix = (pop) => jobCard.mixForProduct('p1', 2, { serviceId: 'svc1', dbh, deps: { getHourly: async () => hours([pop, 0, 0, 0]) }, now: NOW });

  test('every reading keeps the dose, above 80% too (owner 2026-10-29)', async () => {
    const caution = await mix(65);
    expect(caution.sprayCheck).toEqual({ verdict: 'caution', reason: '65% chance of rain at 2 PM. No spraying during rain.', action: 'Spray before the rain starts, or after it stops.' });
    expect(caution.amount).not.toBeNull();
    const likely = await mix(85);
    expect(likely.sprayCheck).toEqual({ verdict: 'caution', reason: '85% chance of rain at 2 PM. No spraying during rain.', level: 'warning', action: 'Spray before the rain starts, or after it stops.' });
    expect(likely.amount).not.toBeNull();
  });

  test('a product an add-on\'s line names takes the add-on\'s Waves rule, as on the card (Codex P2)', async () => {
    const talus = { id: 'p2', name: 'Talus IGR', category: 'insecticide', default_rate: '0.5', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    const protocols = {
      pest: { visits: [{ visit: 1, month: 'Any', primary: 'Talus IGR 0.5 fl oz/gal' }] },
      tree_shrub: { visits: [{ visit: 9, month: 'Sep', primary: 'Talus IGR 0.5 fl oz/gal for whitefly/scale nymphs' }] },
    };
    tables.products_catalog = [talus];
    // Rain at 4 pm: inside the Tree & Shrub 3 h from a 2 pm start, outside the pest visit's 2 h.
    const search = () => jobCard.mixForProduct('p2', 2, { serviceId: 'svc1', dbh, deps: { protocols, getHourly: async () => hours([0, 0, 95, 0]) }, now: NOW });
    const onPest = await search();
    expect(onPest.sprayCheck).toEqual({ verdict: 'ok', reason: null });
    tables.scheduled_service_addons = [{ service_name: 'Tree & Shrub Care', category: 'tree_shrub' }];
    protocols.pest.visits[0] = { visit: 1, month: 'Any', primary: 'Talstar P 1 fl oz/gal' };
    const viaAddon = await search();
    const SKIP = 'Skip it today and note why, or plan a re-treat.';
    expect(viaAddon.sprayCheck).toEqual({ verdict: 'caution', reason: '95% chance of rain at 4 PM. Needs 3 hours to dry.', level: 'warning', action: SKIP });
    expect(viaAddon.amount).not.toBeNull();
    // Named by both, the stricter rule judges it.
    protocols.pest.visits[0] = { visit: 1, month: 'Any', primary: 'Talus IGR 0.5 fl oz/gal' };
    expect((await search()).sprayCheck).toEqual({ verdict: 'caution', reason: '95% chance of rain at 4 PM. Needs 3 hours to dry.', level: 'warning', action: SKIP });
  });

  test('a rain-OK visit (Bora-Care by its catalog key) gets no Waves dry time in the search', async () => {
    const search = () => jobCard.mixForProduct('p1', 2, { serviceId: 'svc1', dbh, deps: { getHourly: async () => hours([0, 95, 95, 0]) }, now: NOW });
    expect((await search()).sprayCheck).toMatchObject({ verdict: 'caution', reason: '95% chance of rain at 3 PM. Needs 2 hours to dry.' });
    tables.scheduled_services = [{ ...visit, service_type: 'Bora-Care Termite Treatment', service_key: 'bora_care' }];
    expect((await search()).sprayCheck).toEqual({ verdict: 'ok', reason: null });
  });

  test('a cockroach visit gets no wind caution in the search (owner 2026-12-24)', async () => {
    tables.products_catalog = [{ ...product, name: 'Tekko Pro IGR', epa_reg_number: '53883-335' }];
    const windy = async () => (await jobCard.mixForProduct('p1', 2, { serviceId: 'svc1', dbh, deps: { getHourly: async () => hours([0, 0, 0, 0], { windMph: 18 }) }, now: NOW })).sprayCheck;
    expect(await windy()).toMatchObject({ verdict: 'caution', reason: '18 mph wind at 2 PM. No spraying above 15 mph.' });
    tables.scheduled_services = [{ ...visit, service_type: 'Cockroach Treatment Service', service_key: 'cockroach_control' }];
    expect(await windy()).toEqual({ verdict: 'ok', reason: null });
  });

  test('a label line for one kind of job reads the visit\'s services, as on the card (Cyper TC: termite only)', async () => {
    const cyper = { id: 'p3', name: 'Cyper TC', category: 'insecticide', formulation: 'EC', epa_reg_number: '53883-92', default_rate: '1', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
    tables.products_catalog = [cyper];
    const windy = async () => (await jobCard.mixForProduct('p3', 2, { serviceId: 'svc1', dbh, deps: { getHourly: async () => hours([0, 0, 0, 0], { windMph: 14 }) }, now: NOW })).sprayCheck;
    expect(await windy()).toEqual({ verdict: 'ok', reason: null });
    tables.scheduled_services = [{ ...visit, service_type: 'Termite Treatment' }];
    expect(await windy()).toEqual({ verdict: 'caution', reason: '14 mph wind at 2 PM. No on-grade spraying above 10 mph.', action: 'Check the wind at the nozzle. Do not spray if it drifts onto beds.' });
  });
});

describe('the spray rain record', () => {
  const input = (shadowVerdicts, issue) => ({
    facts: { serviceId: 'svc1', scheduledDate: '2026-09-04', serviceType: 'Quarterly Pest Control' },
    products: [talak, alpine],
    hourly: hours([70, 85, 20, 10, 90]),
    serviceInstant: NOW,
    live: { hold: false, issue: { kind: 'weather', status: 'unknown', label: 'Weather unknown' } },
    shadow: { verdicts: shadowVerdicts, issue },
  });

  test('the row keeps the worst verdict, the start and 4-hour rain chances, and each product', () => {
    const row = shadowTest.shadowRow(input([
      { productId: 't', verdict: 'caution', reason: '70% chance of rain at 2 PM. No spraying during rain.', source: 'label' },
      { productId: 'a', verdict: 'hold', reason: '85% chance of rain at 3 PM. Needs 2 hours to dry.', source: 'Waves rule' },
    ], { kind: 'weather', status: 'hold', label: 'Rain hold · Waves rule' }));
    expect(row).toEqual({
      scheduled_service_id: 'svc1', visit_date: '2026-09-04', start_at: NOW.toISOString(), service_type: 'Quarterly Pest Control',
      live_label: 'Weather unknown', live_hold: false, shadow_status: 'hold', shadow_label: 'Rain hold · Waves rule',
      start_pop: 70, max_pop_4h: 85, dose_hidden: true,
      products: JSON.stringify([
        { name: 'Atticus Talak 7.9 F', verdict: 'caution', reason: '70% chance of rain at 2 PM. No spraying during rain.', source: 'label' },
        { name: 'Alpine WSG', verdict: 'hold', reason: '85% chance of rain at 3 PM. Needs 2 hours to dry.', source: 'Waves rule' },
      ]),
    });
  });

  test('one upsert per visit and day: the peak moves only when worse, a refresh at most every 10 minutes', async () => {
    const raw = jest.fn(async () => ({ rowCount: 1 }));
    await recordSprayRainShadow({ dbh: { raw }, ...input([{ productId: 't', verdict: 'ok', reason: null }], null) });
    const [sql, bindings] = raw.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(scheduled_service_id, visit_date\) DO UPDATE SET/);
    expect(sql).toMatch(/shadow_status = CASE WHEN .* THEN EXCLUDED\.shadow_status ELSE spray_rain_rule_shadow\.shadow_status END/);
    // A Warning ranks above a plain caution inside the 'caution' status (step 2), on both sides of the comparison.
    expect(sql).toMatch(/jsonb_array_elements\(EXCLUDED\.products\) AS e WHERE e->>'level' = 'warning'/);
    expect(sql).toMatch(/jsonb_array_elements\(spray_rain_rule_shadow\.products\) AS e WHERE e->>'level' = 'warning'/);
    // The start time and service are the peak read's: they move only with it (Codex P2).
    expect(sql).toMatch(/start_at = CASE WHEN .* THEN EXCLUDED\.start_at ELSE spray_rain_rule_shadow\.start_at END/);
    expect(sql).toMatch(/service_type = CASE WHEN .* THEN EXCLUDED\.service_type ELSE spray_rain_rule_shadow\.service_type END/);
    expect(sql).not.toMatch(/start_at = EXCLUDED\.start_at/);
    expect(sql).toMatch(/OR \(EXCLUDED\.live_hold AND NOT spray_rain_rule_shadow\.live_hold\)/);
    expect(sql).toMatch(/OR spray_rain_rule_shadow\.last_seen_at < now\(\) - interval '10 minutes'/);
    expect(bindings).toEqual(['svc1', '2026-09-04', NOW.toISOString(), 'Quarterly Pest Control', 'Weather unknown', false, 'ok', null, 70, 85, false,
      JSON.stringify([{ name: 'Atticus Talak 7.9 F', verdict: 'ok', reason: null, source: null }])]);
  });

  test('a Warning keeps its level in the row, so warnings stay countable', () => {
    const row = shadowTest.shadowRow(input([{ productId: 'a', verdict: 'caution', level: 'warning', reason: '85% chance of rain at 3 PM. Needs 2 hours to dry.', source: 'Waves rule' }],
      { kind: 'weather', status: 'caution', label: 'Rain warning · Alpine WSG' }));
    expect(row.shadow_status).toBe('caution');
    expect(row.dose_hidden).toBe(false);
    expect(JSON.parse(row.products)).toEqual([{ name: 'Alpine WSG', verdict: 'caution', level: 'warning', reason: '85% chance of rain at 3 PM. Needs 2 hours to dry.', source: 'Waves rule' }]);
  });

  test('no visit id or date writes nothing', async () => {
    const raw = jest.fn();
    const out = await recordSprayRainShadow({ dbh: { raw }, ...input([], null), facts: { serviceId: null, scheduledDate: '2026-09-04' } });
    expect(out).toBeNull();
    expect(raw).not.toHaveBeenCalled();
  });
});

// Owner 2026-10-31 (D1): the wind caution names the compass direction of the hour that gave the reading.
describe('wind direction in the wind caution', () => {
  const windy = { ...catalogOnly, max_wind_mph: 10 };
  const rain = () => rulesOn([windy], PEST);
  const withWind = (winds, dirs = []) => hours([0, 0, 0]).map((h, i) => ({ ...h, windMph: winds[i] ?? 5, ...(dirs[i] !== undefined ? { windDirection: dirs[i] } : {}) }));
  const run = (hourly, products = [windy], rainRules = rain()) => buildSprayCheck({ products, hourly, now: NOW, rainRules }).verdicts[0];

  test('product limit: the direction of the max-wind hour, not the first hour', () => {
    expect(run(withWind([12, 17], ['NE', 'E'])).reason).toBe('17 mph wind from the E at 3 PM. No spraying above 10 mph.');
    expect(run(withWind([17, 12], ['ENE', 'E'])).reason).toBe('17 mph wind from the ENE at 2 PM. No spraying above 10 mph.');
  });

  test('unknown direction keeps today\'s exact text', () => {
    expect(run(withWind([14])).reason).toBe('14 mph wind at 2 PM. No spraying above 10 mph.');
    expect(run(withWind([14], [null])).reason).toBe('14 mph wind at 2 PM. No spraying above 10 mph.');
    expect(run(withWind([12, 17], ['NE', null])).reason).toBe('17 mph wind at 3 PM. No spraying above 10 mph.');
  });

  test('label wind line carries the direction too', () => {
    const artavia = { id: 'v', name: 'Artavia 2 SC (Azoxy)', category: 'fungicide', formulation: 'SC', epa_reg_number: '91234-74' };
    const rows = [14, 16].map((windMph, i) => ({ startTime: new Date(NOW.getTime() + i * 3600000).toISOString(), temperatureF: 85, windMph, rainChance: 0, windDirection: i ? 'SSE' : 'S' }));
    const out = buildSprayCheck({ products: [artavia], hourly: rows, now: NOW, rainRules: rulesOn([artavia], 'Every 6 Weeks Lawn Care Service') }).verdicts[0];
    expect(out.reason).toBe('16 mph wind from the SSE at 3 PM. No spraying above 15 mph.');
  });

  test('the direction changes nothing but the words: same verdict, level, kind, action', () => {
    const plain = run(withWind([14]));
    const dir = run(withWind([14], ['E']));
    const { reason: a, ...restPlain } = plain;
    const { reason: b, ...restDir } = dir;
    expect(restDir).toEqual(restPlain);
    expect(b).not.toBe(a);
  });

});

// Owner 2026-10-31: heat index line for the tech, today's visits only. A warning beside the check, never a verdict.
describe('heat safety line (heatSafetyAt)', () => {
  const { heatSafetyAt } = jobCard._test;
  const hot = (extra = {}) => hours([0, 0, 0, 0]).map((h) => ({ ...h, temperatureF: 92, relativeHumidity: 70, ...extra }));

  test('names the hour of the worst heat index among the start hour and the next', () => {
    const rows = hot().map((h, i) => (i === 1 ? { ...h, temperatureF: 96, relativeHumidity: 70 } : i === 2 ? { ...h, temperatureF: 100, relativeHumidity: 80 } : h));
    const out = heatSafetyAt({ hourly: rows, now: NOW, isToday: true });
    expect(out).toMatchObject({ at: '3 PM', level: 'extreme' });
    expect(out.heatIndexF).toBeGreaterThan(115);
    expect(out.text).toMatch(/^Heat index \d+°F at 3 PM, extreme heat\./);
  });

  test('High text, the hour formatted like the wind text', () => {
    const out = heatSafetyAt({ hourly: hot(), now: NOW, isToday: true });
    expect(out).toMatchObject({ at: '2 PM', level: 'high' });
    expect(out.text).toBe(`Heat index ${out.heatIndexF}°F at 2 PM. Drink water every 15 minutes. Rest in the shade.`);
  });

  test('only the start hour and the next count', () => {
    const rows = hot({ temperatureF: 85, relativeHumidity: 50 }).map((h, i) => (i === 2 ? { ...h, temperatureF: 100, relativeHumidity: 60 } : h));
    expect(heatSafetyAt({ hourly: rows, now: NOW, isToday: true })).toBeNull();
  });

  test('no line without humidity, not today, or without a forecast', () => {
    expect(heatSafetyAt({ hourly: hot({ relativeHumidity: null }), now: NOW, isToday: true })).toBeNull();
    expect(heatSafetyAt({ hourly: hot(), now: NOW, isToday: false })).toBeNull();
    expect(heatSafetyAt({ hourly: null, now: NOW, isToday: true })).toBeNull();
  });

  test('the heat readings never change a verdict, a chip, or the check shape', () => {
    const rules = rulesOn([talak, celsius], PEST);
    const run = (hourly) => buildSprayCheck({ products: [talak, celsius], hourly, now: NOW, rainRules: rules });
    const cool = hours([0, 0, 0, 0, 0]).map((h) => ({ ...h, temperatureF: 85, relativeHumidity: 40 }));
    const scorching = cool.map((h) => ({ ...h, temperatureF: 85, relativeHumidity: 100 }));
    const a = run(cool);
    const b = run(scorching);
    expect(b).toEqual(a);
    expect(weatherIssue(b, true)).toEqual(weatherIssue(a, true));
    expect(b.hold).toBe(false);
    expect(Object.keys(b)).not.toContain('heatSafety');
  });
});
