// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import PropertyFacts from './PropertyFacts';

afterEach(cleanup);

function show(homeSizeChoice, { homeSqFt = 3000, typed = String(homeSqFt || '') } = {}) {
  render(<PropertyFacts tool={{
    form: { address: '1010 Example Loop', homeSqFt: typed, lotSqFt: '9541', stories: '2', hasPool: 'NO' },
    profile: { homeSqFt, homeSizeChoice }, hasProfile: true, lookupStatus: { type: 'ok' },
  }} />);
}

describe('PropertyFacts: where a new home\u2019s size came from', () => {
  it.each([
    ['the permit and the web disagree', { basis: 'permit', disagrees: true }, 3000, 'Permit and web sizes differ. Check the home size'],
    ['the size is from a listing', { basis: 'listing' }, 3000, 'Home size is from a listing. Check it'],
    ['nothing was found', { basis: 'ask' }, 0, 'No home size found. Ask for the builder\u2019s floor plan'],
  ])('says so when %s, and stops once someone types a size', (_name, choice, homeSqFt, words) => {
    show(choice, { homeSqFt });
    expect(screen.getByText(words)).toBeInTheDocument();
    cleanup();
    show(choice, { homeSqFt, typed: '2800' });
    expect(screen.queryByText(words)).not.toBeInTheDocument();
  });

  it('says nothing when the permit and the web agree, or the county has the size', () => {
    show({ basis: 'permit', disagrees: false });
    show(undefined);
    expect(screen.queryByText(/home size/i)).not.toBeInTheDocument();
  });
});
