// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { grassWarningsForProduct } from '../../lib/lawn-product-grass-warnings';

describe('grassWarningsForProduct', () => {
  const sampleRules = {
    grassType: 'bahia',
    grassLabel: 'Bahia',
    rules: [
      {
        key: 'celsius_wg',
        pattern: '\\bcelsius\\b',
        message: 'Celsius WG: NOT labeled for Bahiagrass and kills carpetgrass.',
      },
      {
        key: 'drive_xlr8',
        pattern: 'drive\\s*xlr8|quinclorac',
        message: 'Drive XLR8 (quinclorac): NOT labeled for St. Augustine or Bahiagrass.',
      },
    ],
  };

  it('matches matching products and returns empty array for unaffected products', () => {
    expect(grassWarningsForProduct(sampleRules, 'Celsius WG')).toEqual([
      'Celsius WG: NOT labeled for Bahiagrass and kills carpetgrass.',
    ]);
    expect(grassWarningsForProduct(sampleRules, 'Drive XLR8 Post Emergent Liquid Herbicide')).toEqual([
      'Drive XLR8 (quinclorac): NOT labeled for St. Augustine or Bahiagrass.',
    ]);
    expect(grassWarningsForProduct(sampleRules, 'LESCO 44-0-0 Fertilizer')).toEqual([]);
  });

  it('handles null, missing rules, and invalid regex safely without throwing', () => {
    expect(grassWarningsForProduct(null, 'Celsius WG')).toEqual([]);
    expect(grassWarningsForProduct({ rules: [{ key: 'bad', pattern: '(', message: 'broken' }] }, 'Celsius WG')).toEqual([]);
    expect(grassWarningsForProduct(sampleRules, '')).toEqual([]);
  });

  it('deduplicates carpetgrass warning when carpetgrassCelsiusWarning is shown separately, while preserving Bahia caution', () => {
    const carpetOnly = {
      rules: [{ key: 'celsius_wg', pattern: '\\bcelsius\\b', message: 'Celsius WG kills carpetgrass. Do not spray on carpetgrass patches.' }],
    };
    const both = {
      rules: [{ key: 'celsius_wg', pattern: '\\bcelsius\\b', message: 'Celsius WG: NOT labeled for Bahiagrass. Do not spray on Bahia. Celsius WG kills carpetgrass. Do not spray on carpetgrass patches.' }],
    };
    const unknownBoth = {
      rules: [{ key: 'celsius_wg', pattern: '\\bcelsius\\b', message: 'Check grass first: Celsius WG is NOT labeled for Bahiagrass and kills carpetgrass.' }],
    };
    expect(grassWarningsForProduct(carpetOnly, 'Celsius WG', { skipCarpetgrass: true })).toEqual([]);
    expect(grassWarningsForProduct(both, 'Celsius WG', { skipCarpetgrass: true })).toEqual([
      'Celsius WG: NOT labeled for Bahiagrass. Do not spray on Bahia.',
    ]);
    expect(grassWarningsForProduct(unknownBoth, 'Celsius WG', { skipCarpetgrass: true })).toEqual([
      'Check grass first: Celsius WG is NOT labeled for Bahiagrass.',
    ]);
  });

  it('wires grassWarningsForProduct into both FastCompleteLawnSheet and FastCompleteLawnReserviceSheet without blocking', () => {
    const fastSheet = fs.readFileSync(path.resolve(import.meta.dirname, 'FastCompleteLawnSheet.jsx'), 'utf8');
    const reserviceSheet = fs.readFileSync(path.resolve(import.meta.dirname, 'FastCompleteLawnReserviceSheet.jsx'), 'utf8');
    expect(fastSheet).toContain('grassWarningsForProduct(ctx.grassProductWarnings, row.name');
    expect(reserviceSheet).toContain('grassWarningsForProduct(ctx.grassProductWarnings, row.name)');
  });
});
