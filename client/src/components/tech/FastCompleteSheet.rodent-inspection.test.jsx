// @vitest-environment jsdom
/**
 * Diagnostic Rodent Inspection Mode on FastCompleteSheet (owner 2026-12-16):
 * - Hides Products Applied and lawn/yard tips ("Matched to this yard")
 * - Disables product voice fill and forces products: [] on submit
 * - Shows Findings (TypedRecordCard) directly above Generate on Step 1 without
 *   requiring a redundant 6-tier Rodent Activity score
 * - Leaves "Who was on site (required)" blank until picked (includes Met agent /
 *   property manager) and holds Generate/Complete until selected
 * - Shows 1-tap overnight duration chips (25/35/45/60 min) for admins only
 *   when elapsed > 2h and submits timeOnSite without altering raw timestamps
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => <div role="dialog" aria-label="Tracer" /> }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => <div role="dialog" aria-label="Photo manager" /> }));

import FastCompleteSheet from './FastCompleteSheet';

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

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
          id: 'svc-ri-101',
          customerName: 'Customer #101',
          customerId: 'cust-101',
          propertyId: 'prop-101',
          serviceType: 'Rodent Inspection Service',
          scheduledDate: '2026-12-15',
          address: { line1: 'Property #101' },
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
  request.calls = () => calls;
  request.bodies = (suffix) => calls.filter((c) => c.path.endsWith(suffix)).map((c) => c.body);
  return request;
}

function makeInspectionService(onSiteAt) {
  return {
    id: 'svc-ri-101',
    customerName: 'Customer #101',
    serviceType: 'Rodent Inspection Service',
    address: 'Property #101',
    timeLabel: '3:00 PM',
    onSiteAt,
    reportFlow: true,
    typedFlow: true,
    typedType: 'rodent_inspection',
    typedSchema: RODENT_SCHEMA,
    traceEligible: false,
    technicianName: 'Tech #1',
  };
}

describe('FastCompleteSheet — Rodent Inspection Mode', () => {
  test('hides products/tips, disables product voice fill, requires Who was on site, and allows admin overnight timer chips', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'staff-1', role: 'admin' }));
    const request = makeRequest();
    const threeHoursAgo = new Date(Date.now() - 185 * 60 * 1000).toISOString();

    render(<FastCompleteSheet service={makeInspectionService(threeHoursAgo)} request={request} voiceFillEnabled onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByText('Rodent Inspection details', {}, { timeout: 10000 });

    // Opens in dark-mode Inspection Mode with inspection-specific note placeholder.
    expect(document.querySelector('[data-inspection-mode="true"]')).not.toBeNull();
    const noteBox = screen.getByPlaceholderText(/What you inspected, saw/i);
    expect(noteBox).toBeTruthy();

    // Products Applied and lawn/yard tips are hidden on diagnostic rodent inspections.
    expect(screen.queryByText(/Products/i)).toBeNull();
    expect(screen.queryByText(/Water lawn early/i)).toBeNull();
    // Redundant manual 0..5 Rodent Activity gauge is absent (derived from activity_found).
    expect(screen.queryByText(/Rodent Activity \(required\)/i)).toBeNull();

    // Mentioning a product in notes does NOT trigger product voice extraction on diagnostic inspections.
    fireEvent.change(noteBox, { target: { value: 'Inspected attic; customer asked about Taurus SC outside.' } });

    // Admin sees 1-tap overnight duration chips (>2h).
    expect(screen.getByText(/Timer ran 3h/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '35 min' }));

    // Who was on site starts blank and blocks Generate until chosen.
    expect(screen.getByText('Who was on site (required)')).toBeTruthy();
    expect(await screen.findByText('Select who was on site.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Met agent / property manager' }));
    expect(screen.queryByText('Select who was on site.')).toBeNull();

    // Generate -> Complete sends met_agent_property_manager + timeOnSite: 35, products: [], zero /voice-fill calls.
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    await screen.findByRole('button', { name: 'Send and finish' });
    fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));

    await waitFor(() => expect(request.bodies('/complete')).toHaveLength(1));
    expect(request.calls().some((c) => c.path.includes('voice-fill'))).toBe(false);
    const [payload] = request.bodies('/complete');
    expect(payload.customerInteraction).toBe('met_agent_property_manager');
    expect(payload.timeOnSite).toBe(35);
    expect(payload.products).toEqual([]);
  });

  test('hides overnight duration override chips for non-admin technicians so /complete never 403s', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'staff-2', role: 'technician' }));
    const request = makeRequest();
    const threeHoursAgo = new Date(Date.now() - 185 * 60 * 1000).toISOString();

    render(<FastCompleteSheet service={makeInspectionService(threeHoursAgo)} request={request} onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByText('Rodent Inspection details', {}, { timeout: 10000 });

    expect(screen.queryByText(/Timer ran 3h/i)).toBeNull();
    expect(screen.queryByRole('button', { name: '35 min' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Met agent / property manager' }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    await screen.findByRole('button', { name: 'Send and finish' });
    fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));

    await waitFor(() => expect(request.bodies('/complete')).toHaveLength(1));
    const [payload] = request.bodies('/complete');
    expect(payload.timeOnSite).toBeUndefined();
  });

  test('passes the gallons sprayed and the selected overnight duration chip through one-tap completion submissions for admins', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'staff-1', role: 'admin' }));
    const { oneTapVisitCompletionBody } = await import('./fastCompleteOneTap');
    const body = oneTapVisitCompletionBody({
      form: { note: 'Completed exterior perimeter', customerHome: 'tech_home_spoke_with_them', tipId: '', customTip: '' },
      rows: [{ productId: 'demand', active: true, totalAmount: '0.3', amountUnit: 'fl_oz', sprayedGallons: 1.5 }],
      mode: null,
      lane: null,
      houseMix: false,
      perimeterFeet: null,
      trace: { loaded: true, failed: false, zone: null },
      visitIdentity: null,
      tipsAvailable: false,
      customerText: {},
      promiseMarks: [],
      visitPhotos: { loaded: true, failed: false, photos: [] },
      timeOnSiteField: { timeOnSite: 35 },
      recordedApplication: () => ({}),
      followsVisitMethod: () => false,
    });
    expect(body.timeOnSite).toBe(35);
    expect(body.products).toEqual([{ productId: 'demand', totalAmount: 0.3, amountUnit: 'fl_oz', sprayedGallons: 1.5 }]);
  });
});
