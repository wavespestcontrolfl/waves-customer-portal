import { describe, expect, test } from 'vitest';
import { spotTargetsOf, targetBodyFields } from './lawn-spot-target';

const BLOCK = { v: 1, fungicide: ['Large patch', 'Dollar spot', 'Take-all root rot'], insecticide: ['Southern chinch bugs', 'White grubs'], chinch: 'Southern chinch bugs', takeAll: 'Take-all root rot' };
const config = spotTargetsOf({ spotTargets: BLOCK });
const row = (category, extra = {}) => ({ productId: 'AAAA-1', product: { category }, method: 'spot_treatment', ...extra });

describe('spotTargetsOf', () => {
  test('reads the server block, or answers null', () => {
    expect(config).toEqual({ fungicide: BLOCK.fungicide, insecticide: BLOCK.insecticide });
    expect(spotTargetsOf({})).toBeNull();
    expect(spotTargetsOf({ spotTargets: { v: 2, fungicide: ['x'] } })).toBeNull();
    expect(spotTargetsOf({ spotTargets: { v: 1, fungicide: [], insecticide: [] } })).toBeNull();
  });
});

describe('targetBodyFields (decided at payload time)', () => {
  test('always carries targets; the chinch hint only for a spot insecticide row the chinch entry opened', () => {
    expect(targetBodyFields(row('fungicide'), config)).toEqual({ targets: [] });
    expect(targetBodyFields(row('fungicide', { spotTarget: 'Dollar spot' }), config)).toEqual({ targets: ['Dollar spot'] });
    expect(targetBodyFields(row('insecticide', { guided: 'chinch' }), config)).toEqual({ targets: [], targetFind: 'chinch' });
  });
  test('the standing Found tap (the product id, no guided marker) is a chinch find for that spot insecticide row only', () => {
    expect(targetBodyFields(row('insecticide'), config, { chinchTap: 'aaaa-1' })).toEqual({ targets: [], targetFind: 'chinch' });
    expect(targetBodyFields(row('insecticide'), config, { chinchTap: 'bbbb-2' })).toEqual({ targets: [] });
    expect(targetBodyFields(row('insecticide', { method: 'broadcast_spray' }), config, { chinchTap: 'aaaa-1' })).toEqual({ targets: [] });
    expect(targetBodyFields(row('fungicide'), config, { chinchTap: 'aaaa-1' })).toEqual({ targets: [] });
    expect(targetBodyFields(row('insecticide'), null, { chinchTap: 'aaaa-1' })).toEqual({ targets: [] });
  });
  test('a row that is no longer a spot row sends no target and no chinch hint', () => {
    expect(targetBodyFields(row('fungicide', { spotTarget: 'Dollar spot', method: 'broadcast_spray' }), config)).toEqual({ targets: [] });
    expect(targetBodyFields(row('insecticide', { guided: 'chinch', method: 'granular_broadcast' }), config)).toEqual({ targets: [] });
  });
  test('a target of another family than the row\'s product (a product changed under the pick) is not sent', () => {
    expect(targetBodyFields(row('insecticide', { spotTarget: 'Dollar spot' }), config)).toEqual({ targets: [] });
    expect(targetBodyFields(row('fungicide', { spotTarget: 'White grubs' }), config)).toEqual({ targets: [] });
    expect(targetBodyFields(row('herbicide', { spotTarget: 'Dollar spot' }), config)).toEqual({ targets: [] });
  });
  test('a fungicide row never sends the chinch hint, and with no lists in the context nothing is sent', () => {
    expect(targetBodyFields(row('fungicide', { guided: 'chinch' }), config)).toEqual({ targets: [] });
    expect(targetBodyFields(row('fungicide', { spotTarget: 'Dollar spot' }), null)).toEqual({ targets: [] });
    expect(targetBodyFields(row('insecticide', { guided: 'chinch' }))).toEqual({ targets: [] });
  });
});
