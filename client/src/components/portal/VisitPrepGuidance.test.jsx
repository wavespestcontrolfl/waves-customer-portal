// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import VisitPrepGuidance, { VISIT_PREP_COPY, visitPrepFamily, visitPrepItems } from './VisitPrepGuidance';

afterEach(() => cleanup());

describe('visitPrepFamily precedence', () => {
  it('matches termite, rodent, mosquito, tree & shrub before lawn and pest', () => {
    expect(visitPrepFamily('Quarterly Pest Control')).toBe('pest');
    expect(visitPrepFamily('Termite Bait Monitoring')).toBe('termite');
    expect(visitPrepFamily('Rodent Pest Control')).toBe('rodent');
    expect(visitPrepFamily('Seasonal Mosquito Control')).toBe('mosquito');
    expect(visitPrepFamily('Tree & Shrub Care')).toBe('tree_shrub');
    expect(visitPrepFamily('Palm Fertilization')).toBe('tree_shrub');
    expect(visitPrepFamily('St. Augustine Lawn Care')).toBe('lawn');
    expect(visitPrepFamily('General Consultation')).toBe('general');
    expect(visitPrepFamily('Custom Service', 'termite_bait')).toBe('termite');
  });

  it('uses audience-neutral defaults and commercial wording only when isCommercial is true', () => {
    for (const family of Object.keys(VISIT_PREP_COPY)) {
      const def = VISIT_PREP_COPY[family].default.join(' ');
      expect(def).not.toMatch(/\bpets?\b|\bkids?\b|\bchildren\b/i);
      const com = VISIT_PREP_COPY[family].commercial.join(' ');
      expect(com).not.toMatch(/\bpets?\b|\bkids?\b|\byour home\b/i);
    }

    expect(visitPrepItems({ serviceType: 'Lawn Care', isCommercial: false }).join(' ')).toMatch(/everyone/);
    expect(visitPrepItems({ serviceType: 'Lawn Care', isCommercial: true }).join(' ')).toMatch(/staff and guests/i);
  });

  it('renders the checklist card for upcoming visits', () => {
    render(<VisitPrepGuidance visit={{ serviceType: 'Commercial Pest Control', isCommercial: true }} />);
    expect(screen.getByText('Before & after your visit')).toBeInTheDocument();
    expect(screen.getByText(/Keep staff and guests off treated areas/)).toBeInTheDocument();
  });
});
