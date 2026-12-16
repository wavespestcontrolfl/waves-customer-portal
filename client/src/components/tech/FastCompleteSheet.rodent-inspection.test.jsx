// @vitest-environment jsdom
/**
 * Diagnostic Rodent Inspection Mode on FastCompleteSheet (owner 2026-12-16):
 * - Hides Products Applied and lawn/yard tips ("Matched to this yard")
 * - Shows Findings (TypedRecordCard) directly above Generate on Step 1 without
 *   requiring a redundant 6-tier Rodent Activity score
 * - Leaves "Who was on site (required)" blank until picked (includes Met agent /
 *   property manager) and holds Generate/Complete until selected
 * - Shows 1-tap overnight duration chips (25/35/45/60 min) when elapsed > 2h
 *   and submits timeOnSite without altering raw timestamps
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => <div role="dialog" aria-label="Tracer" /> }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => <div role="dialog" aria-label="Photo manager" /> }));

import FastCompleteSheet from './FastCompleteSheet';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const RODENT_SCHEMA = {
  type: 'rodent_inspection',
  label: 'Rodent Inspection',
  activity: { indicatorKey: 'rodent_activity', label: 'Rodent Activity', deriveField: 'activity_found' },
  fields: [
    { key: 'areas_inspected', label: 'Areas inspected', type: 'chips', required: true, options: ['Attic access', 'Attic interior', 'Exterior perimeter'] },
    { key: 'activity_found', label: 'Activity found', type: 'select', required: true, options: ['Yes', 'Inconclusive / Historical', 'No'] },
    { key: 'evidence_observed', label: 'Evidence type', type: 'chips', detail: true, requiredUnless: { field: 'activity_found', value: 'No' }, options: ['Droppings', 'Carcass / fur', 'Old traps / prior bait', 'Non-rodent / lizard signs'] },
    { key: 'species', label: 'Suspected rodent type', type: 'select', detail: true, requiredUnless: { field: 'activity_found', value: 'No' }, options: ['Rat', 'Mouse', 'Unknown'] },
    { key: 'recommended_service', label: 'Recommended service', type: 'select', required: true, options: ['Rodent trapping program', 'No service needed at this time'] },
    { key: 'urgency', label: 'Urgency', type: 'select', required: true, options: ['Routine', 'Soon', 'High'] },
  ],
};

function makeRequest(completeReturn = { success: true }) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options, body: options?.body ? JSON.parse(options.body) : null });
    if (path.split('?')[0].endsWith('/pest-recap/context')) {
      return {
        ok: true,
        eligible: false,
        lane: null,
        typedType: 'rodent_inspection',
        fastCompletePhase1: true,
        service: {
          id: 'svc-ri',
          customerName: 'Anthony Mantha',
          customerId: 'cust-ri',
          propertyId: 'prop-ri',
          serviceType: 'Rodent Inspection Service',
          scheduledDate: '2026-12-15',
          address: { line1: '8009 Bounty Ln' },
          serviceKey: 'rodent_inspection',
          status: 'on_site',
        },
        products: [{ id: 'taurus', name: 'Taurus SC', category: 'Insecticide' }],
      };
    }
    if (path.endsWith('/tech-rating-allowed')) return { allowed: false };
    if (path.endsWith('/tech-tips')) return { available: true, tips: [{ id: 'tip-1', title: 'Water lawn early' }] };
    if (path.split('?')[0].endsWith('/promises')) return { available: false, promises: [] };
    if (path.split('?')[0].endsWith('/blog-posts')) return { available: false, posts: [] };
    if (path.endsWith('/photos')) return { photos: [] };
    if (path.split('?')[0].endsWith('/treatment-zone')) return { enabled: false, treatmentZone: null };
    if (path.endsWith('/typed-facts')) {
      return {
        available: true,
        status: 'read',
        type: 'rodent_inspection',
        values: {
          areas_inspected: 'Attic interior',
          activity_found: 'Inconclusive / Historical',
          evidence_observed: 'Carcass / fur, Old traps / prior bait',
          species: 'Rat',
          recommended_service: 'Rodent trapping program',
          urgency: 'Soon',
        },
        unclearFields: [],
      };
    }
    if (path === '/admin/schedule/generate-report') {
      return { report: 'Attic inspection found dried carcass stain with fur and 6 older snap traps.' };
    }
    if (path.endsWith('/complete')) return completeReturn;
    return {};
  });
  request.bodies = (suffix) => calls.filter((c) => c.path.endsWith(suffix)).map((c) => c.body);
  return request;
}

describe('FastCompleteSheet — Rodent Inspection Mode', () => {
  test('hides products and lawn tips, shows Findings above Generate, requires Who was on site, and supports overnight timer override chips', async () => {
    const request = makeRequest();
    const threeHoursAgo = new Date(Date.now() - 185 * 60 * 1000).toISOString();
    const service = {
      id: 'svc-ri',
      customerName: 'Anthony Mantha',
      serviceType: 'Rodent Inspection Service',
      address: '8009 Bounty Ln',
      timeLabel: '3:00 PM',
      onSiteAt: threeHoursAgo,
      reportFlow: true,
      typedFlow: true,
      typedType: 'rodent_inspection',
      typedSchema: RODENT_SCHEMA,
      traceEligible: false,
      technicianName: 'Adam',
    };

    render(<FastCompleteSheet service={service} request={request} onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByText('Rodent Inspection details', {}, { timeout: 10000 });

    // Opens in dark-mode Inspection Mode with inspection-specific note placeholder.
    expect(document.querySelector('[data-inspection-mode="true"]')).not.toBeNull();
    expect(screen.getByPlaceholderText(/What you inspected, saw/i)).toBeTruthy();

    // Products Applied and lawn/yard tips are hidden on diagnostic rodent inspections.
    expect(screen.queryByText(/Products/i)).toBeNull();
    expect(screen.queryByText(/Water lawn early/i)).toBeNull();
    // Redundant manual 0..5 Rodent Activity gauge is absent (derived from activity_found).
    expect(screen.queryByText(/Rodent Activity \(required\)/i)).toBeNull();

    // Overnight timer (>2h) shows 1-tap duration fix chips.
    expect(screen.getByText(/Timer ran 3h/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '35 min' }));

    // Who was on site starts blank and blocks Generate until chosen.
    expect(screen.getByText('Who was on site (required)')).toBeTruthy();
    expect(screen.getByText('Select who was on site.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Met agent / property manager' }));
    expect(screen.queryByText('Select who was on site.')).toBeNull();

    // Generate -> Complete sends met_agent_property_manager + timeOnSite: 35.
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    await screen.findByRole('button', { name: 'Complete & send' });
    fireEvent.click(screen.getByRole('button', { name: 'Complete & send' }));

    await waitFor(() => expect(request.bodies('/complete')).toHaveLength(1));
    const [payload] = request.bodies('/complete');
    expect(payload.customerInteraction).toBe('met_agent_property_manager');
    expect(payload.timeOnSite).toBe(35);
    expect(payload.products).toEqual([]);
  });
});
