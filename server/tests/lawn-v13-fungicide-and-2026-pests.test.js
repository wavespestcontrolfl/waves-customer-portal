// Lawn protocol v13 soil-temp disease triggers & 2026 SWFL pest defenses (owner 2026-12-07, PR 2).
// Verifies Headway backpack compliance + EPA 89442-41 handheld block + UF FAWN soil-temp triggers,
// Suprado 4-hour same-day irrigation & limits, Dismiss Mar-Nov restoration, Pasture Mealybug,
// Dylox pH > 7.5 hydrolysis, and UF/IFAS lab-gated nematode note.
const v13 = require('../config/lawn-protocol-v13.json');
const caps = require('../config/lawn-v13-count-caps');
const { LABEL_RAIN_RULES } = require('../config/label-rain-rules');
const { classifyLawnProduct } = require('../services/service-report/lawn-expectations');
const { validateRule } = require('../services/service-report/lawn-watering-rule');
const { buildWateringInstruction } = require('../services/service-report/lawn-watering-instruction');
const { etDateString } = require('../utils/datetime-et');
const migration = require('../models/migrations/20261208130000_lawn_v13_fungicide_and_2026_pests');
const wateringFixture = require('./fixtures/lawn-watering-rules-v13-2026-10-22.json');

const TRACKS = Object.keys(v13);
const visit = (track, month) => v13[track].visits.find((v) => v.month === month);

describe('Fix 5: soil-temp disease triggers, Headway backpack compliance, and EPA 89442-41 verified limits', () => {
  test.each(TRACKS)('%s: Apr/Oct Take-All keeps EPA-legal Headway (3 fl oz in 5 gal) with 80-86 F soil-temp trigger and blocks AzProp backpack use', (track) => {
    for (const month of ['Apr', 'Oct']) {
      const sec = visit(track, month).secondary;
      expect(sec).toMatch(/Headway Fungicide — mapped take-all areas, second (?:spring|fall) application, 3 fl oz per 1,000 sq ft in 5 gal of water, 30 days after the first application \(UF FAWN \/ GreenCast 2-inch soil temp 80 to 86 F\)/);
      expect(sec).not.toMatch(/AzProp Select/);
    }
    const notes = v13[track].notes.join('\n');
    expect(notes).toMatch(/UF FAWN \/ GreenCast 2-inch soil temperature is 80 to 86 F/);
    expect(notes).toMatch(/never use SDHIs \(Velista\) for take-all/);
    expect(notes).toMatch(/soil temperature drops below 80 F/);
    expect(notes).toMatch(/AzProp Select \(EPA 89442-41, 2025-11-10 label\) caps handheld landscape-turf sprays at 0\.6 fl oz\/acre/);
    expect(notes).toMatch(/Quali-Pro Strobe Pro SC, EPA 53883-418, max 0\.62 fl oz\/gal/);
    expect(notes).not.toMatch(/Headway Fungicide \(or AzProp Select\)/);
  });

  test('label-rain-rules carries verified EPA 53883-418 (15 mph wind p.7, no waterIn), EPA 89442-41 (10 mph ground boom, p.6; waterIn p.9) and EPA 53883-480 (duringRain/wind p.5, waterIn p.9)', () => {
    expect(LABEL_RAIN_RULES['53883-418']).toMatchObject({
      product: 'Quali-Pro Strobe Pro SC',
      label: '053883-00418-20260817.pdf',
      wind: { mph: 15, page: 7 },
    });
    expect(LABEL_RAIN_RULES['53883-418'].waterIn).toBeUndefined();
    expect(classifyLawnProduct('Quali-Pro Strobe Pro SC')).toMatchObject({ family: 'fungicide' });
    expect(LABEL_RAIN_RULES['89442-41']).toMatchObject({
      product: 'AzProp Select Fungicide',
      label: '089442-00041-20251110.pdf',
      wind: { mph: 10, page: 6 },
      waterIn: { page: 9 },
    });
    expect(LABEL_RAIN_RULES['53883-480']).toMatchObject({
      product: 'Suprado Insecticide',
      label: '053883-00480-20230908.pdf',
      duringRain: { page: 5 },
      wind: { mph: 15, page: 5 },
      waterIn: { page: 9 },
    });
    expect(LABEL_RAIN_RULES['53883-480'].waterIn.quote).toMatch(/watered in immediately with 0\.25" - 0\.5"/);
  });
});

describe('Fix 6: Suprado prompt same-day irrigation & limits, Dismiss Mar-Nov, Pasture Mealybug, Dylox pH, and Nematode lab note', () => {
  test.each(TRACKS)('%s: Suprado Apr-Oct (4 gal/1k thatch + 4h same-day water-in), Dismiss Mar-Nov (no do-not-reorder), Pasture Mealybug, Dylox pH, lab-gated nematodes', (track) => {
    for (const m of ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct']) {
      expect(visit(track, m).secondary).toMatch(/Suprado Insecticide — resistant chinch bug nymphs.*4 gal of water into the thatch; water in same day within 4 hours with 0\.25 to 0\.5 in/);
    }
    for (const m of ['Jan', 'Feb', 'Mar', 'Nov', 'Dec']) {
      expect(visit(track, m).secondary).not.toMatch(/Suprado Insecticide/);
    }
    for (const m of ['Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov']) {
      expect(visit(track, m).secondary).toMatch(/Dismiss 64 oz — green kyllinga and sedge spots/);
    }
    for (const m of ['Jan', 'Feb', 'Dec']) {
      expect(visit(track, m).secondary).not.toMatch(/Dismiss 64 oz/);
    }
    const notes = v13[track].notes.join('\n');
    const rules = v13[track].safety_rules.join('\n');
    expect(notes).not.toMatch(/do not reorder/i);
    expect(rules).not.toMatch(/do not reorder/i);
    expect(notes).toMatch(/Pasture mealybug \(Heliococcus novovillei, confirmed in Sarasota County Oct 30, 2026\)/);
    expect(notes).toMatch(/Mow below 8 in, wait 7 days for regrowth/);
    expect(notes).toMatch(/Dylox hydrolyzes rapidly above pH 7\.5/);
    expect(rules).toMatch(/hydrolyzes rapidly above pH 7\.5/);
    expect(notes).toMatch(/Indemnify \(fluopyram; sting and root-knot\) or Nimitz Pro G \(fluensulfone; sting and lance\)/);
    expect(notes).toMatch(/never sell or apply nematicides without a lab assay/);
  });

  test('Suprado uses Waves program 4-hour water-in (by 2 PM at 10 AM) and never discards Advion bait 3-day hold', () => {
    const validated = validateRule(migration.SUPRADO_WATERING);
    expect(validated.valid).toBe(true);
    expect(wateringFixture['Suprado Insecticide']).toEqual(migration.SUPRADO_WATERING);
    expect(validated.rule.source).toBe('owner');
    expect(validated.rule.water_in_same_day).toBeUndefined();

    const morning = buildWateringInstruction({
      rules: [{ name: 'Suprado Insecticide', rule: validated.rule }],
      completedAt: '2026-06-15T14:00:00Z', plainWhenNoSetup: true, labelFirst: true,
    });
    expect(morning.state).toBe('water_in');
    expect(morning.waterInByLabel).toBe('2 PM today');
    expect(morning.lines.join(' ')).toContain('by 2 PM today');
    expect(morning.lines.join(' ')).not.toMatch(/11 PM|tomorrow/i);

    const afternoon = buildWateringInstruction({
      rules: [{ name: 'Suprado Insecticide', rule: validated.rule }],
      completedAt: '2026-06-15T20:00:00Z', plainWhenNoSetup: true, labelFirst: true,
    });
    expect(afternoon.state).toBe('water_in');
    expect(afternoon.waterInByLabel).toBe('8 PM tonight');
    expect(etDateString(new Date(afternoon.waterInBy))).toBe('2026-06-15');

    // Beside Advion Insect Granule (even with yields_to_label_water_in: true from 20261025020000),
    // Suprado's owner/program 4h rule NEVER discards Advion's 72-hour bait hold.
    const advionWithYield = validateRule({
      ...wateringFixture['Advion Insect Granule'],
      yields_to_label_water_in: true,
    }).rule;
    const withAdvion = buildWateringInstruction({
      rules: [
        { name: 'Suprado Insecticide', rule: validated.rule },
        { name: 'Advion Insect Granule', rule: advionWithYield },
      ],
      completedAt: '2026-06-15T14:00:00Z', plainWhenNoSetup: true, labelFirst: true,
    });
    expect(withAdvion.state).toBe('hold_then_water_in');
    expect(withAdvion.yielded).toBeUndefined();
    expect(Date.parse(withAdvion.holdUntil) - Date.parse('2026-06-15T14:00:00Z')).toBe(72 * 3600000);
    expect(Date.parse(withAdvion.waterInBy) - Date.parse(withAdvion.holdUntil)).toBe(4 * 3600000);

    // Beside Artavia 2 SC (until dry), waits for spray to dry then waters in by 2 PM today.
    const withArtavia = buildWateringInstruction({
      rules: [
        { name: 'Suprado Insecticide', rule: validated.rule },
        { name: 'Artavia 2 SC (Azoxy)', rule: validateRule(wateringFixture['Artavia 2 SC (Azoxy)']).rule },
      ],
      completedAt: '2026-06-15T14:00:00Z', plainWhenNoSetup: true, labelFirst: true,
    });
    expect(withArtavia.state).toBe('hold_then_water_in');
    expect(withArtavia.waterInByLabel).toBe('2 PM today');
  });

  test('Suprado and Dismiss carry EPA annual caps (6.76 and 0.275 fl oz/1k/yr), blocking a second 0.18 fl oz/1k Dismiss pass on the same spot', () => {
    const supradoEntry = caps.V13_MORE_LIMITS.find((e) => e.name === 'Suprado Insecticide');
    expect(supradoEntry).toMatchObject({
      minIntervalDays: 30,
      annualAmount: { cap: 6.76, unit: 'fl oz/1000sf/year', fallbackRate: 3.0 },
    });
    const dismissEntry = caps.V13_MORE_LIMITS.find((e) => e.name === 'Dismiss 64 oz');
    expect(dismissEntry).toMatchObject({
      annualAmount: { cap: 0.275, unit: 'fl oz/1000sf/year', fallbackRate: 0.18, yearWindow: 'rolling365' },
    });
    // Synthetic hard_block annual_max_rate row enforces EPA 279-3295 (12 fl oz/ac/yr = 0.275 fl oz/1k/yr) over a rolling 365-day window,
    // blocking a second 0.18 fl oz/1k spot pass (0.36 > 0.275) across Nov -> Mar.
    const dismissLimits = caps.withEntryCaps(dismissEntry, []);
    expect(dismissLimits).toEqual(expect.arrayContaining([
      expect.objectContaining({ limit_type: 'annual_max_rate', limit_value: 0.275, limit_unit: 'fl oz/1000sf/year', year_window: 'rolling365', severity: 'hard_block' }),
    ]));
    expect(0.18 + 0.18).toBeGreaterThan(dismissEntry.annualAmount.cap);
    expect(classifyLawnProduct('Suprado Insecticide')).toMatchObject({ family: 'insecticide', modeLock: 'curative' });
    expect(migration.SUPRADO_SPEC).toMatchObject({
      epa_reg_number: '53883-480', needs_pricing: true, content_status: 'draft',
      default_rate_per_1000: 2.2, max_label_rate_per_1000: 3.0, max_annual_per_1000: 6.76,
    });
  });
});
