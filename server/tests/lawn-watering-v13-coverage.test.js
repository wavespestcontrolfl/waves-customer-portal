// Every product mix the v13 lawn program can put on one visit gets a watering text (owner 2026-10-22: "for all
// combinations, a text goes out, but the text is accurate") once GATE_LAWN_WATERING_EVERY_VISIT resolves targets and
// applies rule E. A mix = every primary product of a month (or of its cadence variant) plus any subset of that
// month's secondaries and add-ons, with or without the liquid K-Flow + Chelated AM pair. A whole-lawn bag the plan swaps for a mapped
// trouble area (GATE_LAWN_DEC_LARGE_PATCH_K: the December 0-0-24) is one more variant of its month, so the swapped visit has a text too. The rules are the catalog's
// after migrations 20261022120000 and 20261022160000 (fixture); a product the program names that the fixture lacks
// fails here, so a new protocol product needs a watering rule first.
const v13 = require('../config/lawn-protocol-v13.json');
const FIXTURE_RULES = require('./fixtures/lawn-watering-rules-v13-2026-10-22.json');
// LESCO Crosscheck Plus (the house bifenthrin since owner ruling 2026-11-18) got its rule in 20261027190000, after the fixture was cut.
const crosscheckFill = require('../models/migrations/20261027190000_watering_rule_lawn_label_pass_2').FILL.find((item) => item.name === 'LESCO Crosscheck Plus');
// LESCO Stonewall 0.37% 18-0-10 (the October bag since owner ruling 2026-11-21) has its rule from 20261022120000; the fixture holds only the
// products the program named on the day it was cut.
const BAG = 'LESCO Stonewall 0.37% 18-0-10';
const bagFill = require('../models/migrations/20261022120000_watering_rule_lawn_label_pass').FILL.find((item) => item.name === BAG);
// The July bag (owner 2026-12-30) has its rule from label pass 2 as well.
const JULY_BAG = 'LESCO Elite 0-0-50 AM 18% S SOP Turfgrass Granular Fertilizer';
const julyRule = require('../models/migrations/20261027190000_watering_rule_lawn_label_pass_2').FILL.find((item) => item.name === JULY_BAG).rule;
const RULES = { ...FIXTURE_RULES, 'LESCO Crosscheck Plus': crosscheckFill.rule, [BAG]: bagFill.rule, [JULY_BAG]: julyRule };
const { validateRule, rulesForTargets } = require('../services/service-report/lawn-watering-rule');
const { buildWateringInstruction } = require('../services/service-report/lawn-watering-instruction');
const { V13_TROUBLE_PRODUCT_SWAPS } = require('../config/lawn-v13-trouble-product-swaps');

const LIQUIDS = ['LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer', 'LESCO Chelated AM + Micros Turf & Ornamental Liquid Micronutrient'];
// Lawn visits end between 9 AM and 6 PM ET (2026-05 to 2026-10): 10 AM and 4 PM, EDT.
const TIMES = ['2026-10-21T14:00:00Z', '2026-10-21T20:00:00Z'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const BANNED = /(keep[^.]{0,20}off|stay off|\bwait\b|\bdry\b)[^.]{0,30}\b\d+\s*(h|hour|min)/i;
// The recipe grammar uses the separator to identify a product line. Bare prose is an
// inspection step (May and July), not a catalog name and therefore has no watering rule.
const namesOf = (text) => String(text || '').split('\n')
  .filter((line) => line.includes(' — '))
  .map((line) => line.split(' — ')[0].trim())
  .filter(Boolean);

function allProgramProductNames() {
  const names = new Set(LIQUIDS);
  for (const program of Object.values(v13)) {
    for (const visit of program.visits) {
      const addOns = Object.values(visit.addOns || {}).flatMap((addOn) => namesOf(addOn.secondary));
      const swaps = V13_TROUBLE_PRODUCT_SWAPS.filter((rule) => MONTHS[rule.month - 1] === visit.month).map((rule) => ({ ...visit, primary: rule.line }));
      for (const variant of [visit, ...Object.values(visit.cadenceVariants || {}), ...swaps]) {
        for (const name of [...namesOf(variant.primary), ...namesOf(variant.secondary), ...addOns]) names.add(name);
      }
    }
  }
  return names;
}

// buildWateringInstruction depends only on the set of distinct normalized rules (product names only appear in failure metadata).
// Deduplicating identical tracks/variants and identical optional rule signatures checks 100% of distinct rule mixes without 2^N blowup.
function ruleSignature(name) {
  const parsed = validateRule(RULES[name]);
  return parsed.valid ? JSON.stringify(rulesForTargets(parsed.rule, [])) : `invalid:${name}`;
}

function visitMixes() {
  const mixes = [];
  const seenVariants = new Set();
  for (const [turf, program] of Object.entries(v13)) {
    for (const visit of program.visits) {
      const addOns = Object.values(visit.addOns || {}).flatMap((addOn) => namesOf(addOn.secondary));
      const swaps = V13_TROUBLE_PRODUCT_SWAPS.filter((rule) => MONTHS[rule.month - 1] === visit.month).map((rule) => ({ ...visit, primary: rule.line }));
      for (const variant of [visit, ...Object.values(visit.cadenceVariants || {}), ...swaps]) {
        const primary = [...new Set(namesOf(variant.primary))].sort();
        const optionalBySig = new Map();
        for (const name of [...new Set([...namesOf(variant.secondary), ...addOns])].sort()) {
          const sig = ruleSignature(name);
          if (!optionalBySig.has(sig)) optionalBySig.set(sig, name);
        }
        const optional = [...optionalBySig.values()];
        const variantKey = JSON.stringify([visit.month, primary, optional]);
        if (seenVariants.has(variantKey)) continue;
        seenVariants.add(variantKey);
        for (let mask = 0; mask < (1 << optional.length); mask += 1) {
          const chosen = optional.filter((_, i) => mask & (1 << i));
          for (const liquids of [[], LIQUIDS]) {
            const names = [...new Set([...primary, ...chosen, ...liquids])];
            if (names.length) mixes.push({ label: `${turf} ${visit.month}`, names });
          }
        }
      }
    }
  }
  return mixes;
}

test('every product the program names has a valid watering rule', () => {
  const named = allProgramProductNames();
  expect(named).toContain('Dylox 420 SL T&O Insecticide');
  expect([...named].some((name) => name.startsWith('Scout May'))).toBe(false);
  for (const name of named) {
    expect({ name, valid: validateRule(RULES[name]).valid }).toEqual({ name, valid: true });
  }
});

test('every program mix gets an accurate-shaped watering text at a daytime completion', () => {
  const failures = [];
  for (const mix of visitMixes()) {
    // No target logged: each target-split product reads its main use (the protocol's).
    const rules = mix.names.flatMap((name) => rulesForTargets(validateRule(RULES[name]).rule, []).map((rule) => ({ name, rule })));
    for (const completedAt of TIMES) {
      const ins = buildWateringInstruction({ rules, completedAt, plainWhenNoSetup: true, labelFirst: true });
      const bad = !ins.state || !ins.lines.length || ins.lines.some((line) => BANNED.test(line))
        || (ins.holdUntil && ins.waterInBy && Date.parse(ins.waterInBy) <= Date.parse(ins.holdUntil));
      if (bad) failures.push(`${mix.label} @ ${completedAt}: ${mix.names.join(' + ')} -> ${ins.state} ${ins.noClaim ? ins.noClaim.reason : ''}`);
    }
  }
  expect(failures.slice(0, 5)).toEqual([]);
});

test('December runs zero-nitrogen Nutra-TECH (retired 10-0-22 -> 0-0-24 swap) and has a valid rule', () => {
  expect(V13_TROUBLE_PRODUCT_SWAPS).toEqual([]);
  const dec = visitMixes().filter((mix) => mix.label.endsWith('Dec'));
  expect(dec.length).toBeGreaterThan(0);
  expect(dec.every((mix) => mix.names.includes('LESCO Nutra-TECH T&O Micronutrient Package'))).toBe(true);
  expect(validateRule(RULES['LESCO Nutra-TECH T&O Micronutrient Package']).valid).toBe(true);
});
