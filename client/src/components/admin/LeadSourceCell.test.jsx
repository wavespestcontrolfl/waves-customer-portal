// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import LeadSourceCell from './LeadSourceCell';

afterEach(cleanup);
const said = { who: 'customer', answer: 'Yelp' };
const shown = (evidence, compact) => render(<LeadSourceCell evidence={evidence} compact={compact} />).container.textContent;

it.each([
  [{ kind: 'google_ads', label: 'Google Ads', strength: 'proven' }, 'Google AdsProven', 'Google Ads · Proven'],
  [{ kind: 'google_ads', label: 'Google Ads', strength: 'proven', said }, 'Google AdsProvenCustomer said: Yelp', 'Google Ads · Proven · Customer said: Yelp'],
  [{ kind: 'direct', label: 'Direct', strength: 'said', said }, 'DirectCustomer said: Yelp', 'Direct · Customer said: Yelp'],
  [{ kind: 'website', label: 'Website', strength: 'unknown' }, 'WebsiteHow they found us: unknown', 'Website · How they found us: unknown'],
  [{ kind: 'unknown', label: 'Source unknown', strength: 'unknown' }, 'Source unknown', 'Source unknown'],
  [{ kind: 'self_reported', label: 'Yelp (customer said)', strength: 'said', said }, 'Yelp (customer said)', 'Yelp (customer said)'],
  [{ kind: 'google_ads', label: 'Google Ads' }, 'Google Ads', 'Google Ads'],
])('says how sure we are: %o', (evidence, full, compact) => {
  expect(shown(evidence)).toBe(full);
  cleanup();
  expect(shown(evidence, true)).toBe(compact);
});
