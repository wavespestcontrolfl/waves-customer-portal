// @vitest-environment jsdom
// The lawn report's "Add your weekly inches in your portal" button points at /?tab=property#irrigation
// (GATE_LAWN_REPORT_POLISH). The Irrigation section carries id="irrigation" and scrolls into view on arrival with that
// hash; a visit without the hash scrolls nothing. The Weekly Inches field is there for a lawn customer.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => ({
  default: {
    getPropertyPreferences: vi.fn(),
    getWateringPlan: vi.fn(),
    updatePropertyPreferences: vi.fn(),
    getServicePreferences: vi.fn(),
    updateServicePreferences: vi.fn(),
  },
}));

import api from '../utils/api';
import { PropertyTab } from './PortalPage';

const lawnCustomer = { id: 'cust-1', firstName: 'Pat', lastName: 'Customer', phone: '9415551234', email: 'pat@example.com', tier: 'Gold', property: {} };
const scrolled = [];
const irrigationSection = () => waitFor(() => { const el = document.getElementById('irrigation'); expect(el).not.toBeNull(); return el; }).then(() => document.getElementById('irrigation'));

beforeEach(() => {
  vi.clearAllMocks();
  scrolled.length = 0;
  api.getWateringPlan.mockResolvedValue({ available: false });
  api.getPropertyPreferences.mockResolvedValue({ preferences: {}, hasLawnCare: true });
  api.getServicePreferences.mockResolvedValue({ preferences: {} });
  Element.prototype.scrollIntoView = function scrollIntoView(options) { scrolled.push({ id: this.id, options }); };
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  delete Element.prototype.scrollIntoView;
  vi.restoreAllMocks();
});

describe('the portal Irrigation section is the target of the report button', () => {
  it('has id="irrigation" and scrolls to it once the tab has loaded, when the URL carries #irrigation', async () => {
    window.history.replaceState(null, '', '/?tab=property#irrigation');
    render(<PropertyTab customer={lawnCustomer} />);
    const target = await irrigationSection();
    expect(target.tagName).toBe('SECTION');
    expect(target).toHaveTextContent('Minutes per zone');
    await waitFor(() => expect(scrolled.filter((entry) => entry.id === 'irrigation').length).toBeGreaterThanOrEqual(1));
    expect(scrolled[0].options).toMatchObject({ block: 'start' });
  });

  it('stops below the sticky portal chrome: the section carries a scroll margin, measured from the header and the tab nav', async () => {
    window.history.replaceState(null, '', '/?tab=property#irrigation');
    // a phone header (sticky at 0, 64 high) and, on desktop, the tab nav stuck at 64 (56 high)
    const chrome = (top, height) => {
      const el = document.createElement('div');
      el.setAttribute('data-portal-sticky', '');
      el.style.position = 'sticky';
      el.style.top = `${top}px`;
      el.getBoundingClientRect = () => ({ top: 0, bottom: height, height, left: 0, right: 0, width: 0 });
      document.body.appendChild(el);
      return el;
    };
    const header = chrome(0, 64);
    const nav = chrome(64, 56);
    render(<PropertyTab customer={lawnCustomer} />);
    const target = await irrigationSection();
    await waitFor(() => expect(scrolled.some((entry) => entry.id === 'irrigation')).toBe(true));
    expect(target.style.scrollMarginTop).toBe('132px'); // 64 + 56 of chrome + 12 gap: the heading is visible
    header.remove();
    nav.remove();
  });

  it('with nothing measurable the section still carries the portal\'s standard 90px margin (as the watering plan card does)', async () => {
    window.history.replaceState(null, '', '/?tab=property');
    render(<PropertyTab customer={lawnCustomer} />);
    const target = await irrigationSection();
    expect(target.style.scrollMarginTop).toBe('calc(90px + env(safe-area-inset-top, 0px))');
  });

  it('scrolls nothing on a plain /?tab=property visit, and no other section is scrolled to', async () => {
    window.history.replaceState(null, '', '/?tab=property');
    render(<PropertyTab customer={lawnCustomer} />);
    await irrigationSection();
    await new Promise((resolve) => { setTimeout(resolve, 900); }); // past the one late re-scroll
    expect(scrolled).toEqual([]);
  });

  it('a different hash scrolls nothing', async () => {
    window.history.replaceState(null, '', '/?tab=property#billing-autopay');
    render(<PropertyTab customer={lawnCustomer} />);
    await irrigationSection();
    await new Promise((resolve) => { setTimeout(resolve, 900); }); // past the one late re-scroll
    expect(scrolled).toEqual([]);
  });

  it('a lawn customer who knows their weekly inches can open the field in that section', async () => {
    window.history.replaceState(null, '', '/?tab=property#irrigation');
    render(<PropertyTab customer={lawnCustomer} />);
    await irrigationSection();
    expect(screen.queryByLabelText('Weekly irrigation inches')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'I know my weekly inches' }));
    expect(document.getElementById('irrigation')).toContainElement(screen.getByLabelText('Weekly irrigation inches'));
  });

  it('a customer the server does not count as lawn care sees no Weekly Inches field (the report button cannot help them)', async () => {
    api.getPropertyPreferences.mockResolvedValue({ preferences: {}, hasLawnCare: false });
    window.history.replaceState(null, '', '/?tab=property#irrigation');
    render(<PropertyTab customer={{ ...lawnCustomer, tier: null }} />);
    await irrigationSection();
    expect(document.getElementById('irrigation')).not.toHaveTextContent(/weekly inches/i);
  });
});

describe('the Pets section is the target of the Home pet-name ask (GATE_PET_NAME_TEXT)', () => {
  it('has id="pets" and scrolls to it once the tab has loaded, when the URL carries #pets', async () => {
    window.history.replaceState(null, '', '/?tab=property#pets');
    render(<PropertyTab customer={lawnCustomer} />);
    const target = await waitFor(() => { const el = document.getElementById('pets'); expect(el).not.toBeNull(); return el; });
    expect(target.tagName).toBe('SECTION');
    expect(target).toHaveTextContent('Pets');
    await waitFor(() => expect(scrolled.filter((entry) => entry.id === 'pets').length).toBeGreaterThanOrEqual(1));
    expect(scrolled.some((entry) => entry.id === 'irrigation')).toBe(false);
  });
});
