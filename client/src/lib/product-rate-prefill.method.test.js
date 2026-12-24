import { expect, it } from 'vitest';
import { APPLICATION_METHODS, normalizeApplicationMethod } from '@application-method';
import { defaultApplicationMethodForLine } from './product-rate-prefill';

it('starts a product on its own catalog method, Bora-Care wood injection included', () => {
  expect(APPLICATION_METHODS).toHaveLength(15);
  for (const method of APPLICATION_METHODS) {
    expect(defaultApplicationMethodForLine({ application_method: method }, 'termite')).toBe(method);
  }
  expect(defaultApplicationMethodForLine({ application_method: 'Wood injection' }, 'termite')).toBe('wood_injection');
  expect(defaultApplicationMethodForLine({ application_method: 'Trunk Injection' }, 'palm')).toBe('trunk_injection');
});

it('reads no method as blank', () => {
  expect(normalizeApplicationMethod('')).toBe('');
  expect(normalizeApplicationMethod(null)).toBe('');
});
