// @vitest-environment jsdom
// The Details block of an open lead. Synthetic data only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LeadDetails, { formatLeadAddress } from './LeadDetails';

const basis = 'The recorded lead source is a Google Business Profile.';
const lead = {
  id: 'lead-qa', phone: '+19415550123', email: 'qa@example.test', address: '100 Test Lane', city: 'Parrish', zip: '34219',
  service_interest: 'Lawn Care', service_display: 'Waves Assessment (Lawn)', lead_type: 'inbound_call',
  first_contact_at: '2026-12-22T17:59:26Z', transcript_summary: 'Bare lawn section.',
  source_evidence: { kind: 'google_business', label: 'Google Business Profile', detail: 'GBP — Parrish', strength: 'proven', basis },
  extracted_data: JSON.stringify({ pain_points: 'HOA letters', quote_promised: true, preferred_date_time: '2026-12-28T14:00' }),
};
const show = (changes = {}) =>
  render(<LeadDetails lead={{ ...lead, ...changes }} saveHeardAbout={vi.fn()} read={vi.fn()} onWarranty={vi.fn()} />).container;
afterEach(cleanup);

describe('LeadDetails', () => {
  it('leaves out what the row above already shows', () => {
    const text = show().textContent;
    for (const repeated of ['Waves Assessment (Lawn)', 'Google Business Profile', 'GBP', 'Source:', 'Proven', 'First contact', 'inbound call', '--', '(941)', 'qa@example.test', '100 Test Lane']) {
      expect(text).not.toContain(repeated);
    }
  });

  it('says what they asked for, and when', () => {
    const text = show().textContent;
    for (const fact of ['Bare lawn section.', 'Concerns: HOA letters', 'Asked for: Lawn Care', 'Quote promised to caller',
      'Preferred time: 12/28/2026, 2:00 PM ET', 'Received: Dec 22, 12:59 PM']) expect(text).toContain(fact);
  });

  it('never repeats the city inside a full address, but keeps a city that only matches the street name', () => {
    expect(formatLeadAddress({ address: '5 Oak St, Palmetto, FL 34221', city: 'Palmetto', zip: '34221' })).toBe('5 Oak St, Palmetto, FL 34221');
    expect(formatLeadAddress({ address: '123 Palmetto Rd', city: 'Palmetto', zip: '34221' })).toBe('123 Palmetto Rd, Palmetto, 34221');
  });

  it('names the page, campaign or town the row has no room for', () => {
    expect(show().textContent).toContain('Town: Parrish');
    cleanup();
    const source_evidence = { kind: 'website', label: 'Website', detail: 'Contact form', strength: 'proven', basis };
    expect(show({ source_evidence }).textContent).toContain('Source: Contact form');
  });

  it('explains the source only when it is not proven', () => {
    expect(show().textContent).not.toContain(basis);
    cleanup();
    expect(show({ source_evidence: { ...lead.source_evidence, strength: 'unknown' } }).textContent).toContain(basis);
  });

  it('shows a builder warranty only when there is one, on the stored day', () => {
    expect(show().textContent).not.toContain('Builder warranty');
    cleanup();
    expect(show({ builder_warranty_provider: 'Example Homes', builder_warranty_expires_on: '2027-03-03T00:00:00.000Z' }).textContent)
      .toContain('Builder warranty: Example Homes, expires Mar 3, 2027');
  });

  it('shows no empty labels for a lead with nothing filled in', () => {
    const text = show({ phone: null, email: null, address: null, city: null, zip: null, service_display: null, transcript_summary: null, extracted_data: null, source_evidence: null, first_contact_at: null }).textContent;
    expect(text).toMatch(/^DetailsHow did you find us\?/);
  });
});
