// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import FastCompleteLawnSheet from './FastCompleteLawnSheet';
import { productCard } from './productLinesTestKit';
import { ProductWarningsProvider } from '../ProductWarnings';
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

describe('the finish form with product warnings off', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  const CATALOG = [
    { id: 'celsius', name: 'Celsius WG', category: 'herbicide', formulation: 'WG' },
    { id: 'blindside', name: 'Blindside Herbicide', category: 'herbicide', formulation: 'WG' },
    { id: 'dismiss', name: 'Dismiss NXT', category: 'herbicide', formulation: 'SC' },
  ];
  const contextFor = (grassType) => ({
    enabled: true, eligible: true, reason: null, visitType: 'recurring', findingsType: null, visitDate: '2026-10-05', turfHeightCapture: false,
    service: { id: 'svc-lawn', customerId: 'cust-1', customerName: 'Pat Jones', serviceType: 'Lawn Care', status: 'confirmed', scheduledDate: '2026-10-05', address: { line1: '123 Main St' }, category: 'lawn_care' },
    plannedProducts: { source: 'plan', month: 10, addOns: [], items: CATALOG.map(({ id, name }) => ({ productId: id, name, applicationMethod: 'broadcast_spray', amount: 3, amountUnit: 'oz', treatedSqft: 5000, areaUnit: 'sqft' })) },
    methods: [{ value: 'broadcast_spray', label: 'Broadcast spray', common: true, requiresSqft: true }],
    assessment: { exists: false, id: null, confirmed: false }, photoStatus: null, previousFrontPhoto: null, readFailures: [],
    // The server's words for the product; the screen's own line is shorter.
    grassProductWarnings: { grassType, otherGrasses: ['bahiagrass'], rules: CATALOG.map(({ id, name }) => ({ key: id, pattern: name, message: `${name}: NOT labeled for Bahiagrass.` })) },
  });
  const LINE = 'Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.';
  const answers = (grassType) => async (url) => {
    if (url.includes('/lawn-fast/context')) return contextFor(grassType);
    if (url.includes('/lawn-assessment/service/')) return { shotListEnabled: true, assessment: null };
    return {};
  };

  it.each([['bahia', true], ['st_augustine', false]])('a lawn recorded as %s: Celsius and Blindside say to stay off it on their own cards: %s', async (grassType, says) => {
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    render(
      <ProductWarningsProvider value={false}>
        <FastCompleteLawnSheet service={{ id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Care', address: '123 Main St' }} request={vi.fn(answers(grassType))} catalog={CATALOG} onClose={() => {}} onCompleted={() => {}} onFullForm={() => {}} />
      </ProductWarningsProvider>,
    );
    await screen.findByRole('heading', { name: 'Lawn photos' });
    expect(['Celsius', 'Blindside', 'Dismiss NXT'].map((name) => productCard(name).textContent.includes(LINE))).toEqual([says, says, false]);
    expect(document.body.textContent).not.toMatch(/NOT labeled/);
  });
});
