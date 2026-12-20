// @vitest-environment jsdom
// New-home estimates (Moving PR B1): a move estimate is previewed with the setup
// fee waived in every mode. A new one sends options.moveId; a reopened one sends
// options.moveEstimateId; an ordinary estimate sends neither.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';

const { openSend } = vi.hoisted(() => ({ openSend: vi.fn() }));
vi.mock('../../components/admin/EstimateSendDialog', () => ({ useEstimateSend: () => openSend }));

const result = { recurring: { tier: 'Bronze', grandTotal: 50, annualAfterDiscount: 600, services: [{ service: 'pest_control', name: 'Pest Control', mo: 50, annual: 600 }] }, oneTime: { total: 0, items: [] }, results: {}, totals: { year2mo: 50, year1: 600 } };
const request = { profile: { homeSqFt: 2000, lotSqFt: 6000 }, selectedServices: ['PEST'], options: { pestTier: 'quarterly' } };
const editSource = { id: 'est-move', status: 'draft', editable: true, editVersion: 'v1', customerId: 'cust-1', customerName: 'QA Contact', customerPhone: '+19415550100', customerEmail: 'qa@example.invalid', address: '100 Example Court', propertyId: 'qa-property', inputs: { svcPest: true, homeSqFt: '2000', lotSqFt: '6000' }, engineRequest: request, result, token: 'tok' };
const moveSource = {
  move: { id: 'move-1', address: '123 Palm Ave, Venice, FL 34285', moveOutDate: '2026-11-01', moveInDate: '2026-11-14' },
  customer: { id: 'cust-1', name: 'QA Contact', phone: '+19415550100', email: 'qa@example.invalid' },
  isRecurringCustomer: false,
  source: { estimateId: 'est-old', inputs: { svcPest: true, homeSqFt: '2000' } },
  planServices: [], leftOut: [],
};
const response = (data, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => data, clone() { return this; }, text: async () => JSON.stringify(data) });

let currentEdit;
let calculateBodies;
beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'fixture');
  calculateBodies = [];
  currentEdit = structuredClone(editSource);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
    const path = String(url);
    if (path.endsWith('/edit-source')) return response(currentEdit);
    if (path.endsWith('/estimate-source')) return response(moveSource);
    if (path.endsWith('/calculate-estimate')) {
      calculateBodies.push(JSON.parse(opts.body));
      return response(structuredClone(result));
    }
    if (path.includes('/discounts')) return response([]);
    return response({});
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

const renderEditor = (props) => render(<MemoryRouter><EstimateToolViewV2 {...props} /></MemoryRouter>);
const generate = async () => {
  fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
  await waitFor(() => expect(calculateBodies.length).toBeGreaterThan(0));
  return calculateBodies[calculateBodies.length - 1].options || calculateBodies[calculateBodies.length - 1];
};

describe('new-home estimate setup-fee waiver in the builder', () => {
  it('a reopened move estimate sends moveEstimateId (never moveId) and shows the waiver banner', async () => {
    currentEdit = { ...editSource, moveEstimate: { moveId: 'move-1', moveOutDate: '2026-11-01', moveInDate: '2026-11-14' } };
    renderEditor({ editEstimateId: 'est-move' });
    await screen.findByDisplayValue('QA Contact');
    const banner = await screen.findByTestId('move-estimate-edit-banner');
    expect(banner).toHaveTextContent('New-home estimate for a move. The $99 setup fee is waived.');
    expect(banner).toHaveTextContent('Move-in Nov 14, 2026');
    const options = await generate();
    expect(options.moveEstimateId).toBe('est-move');
    expect(options).not.toHaveProperty('moveId');
    expect(options.existingCustomerId).toBe('cust-1');
  });

  it('a reopened move estimate offers no multi-property group action', async () => {
    currentEdit = { ...editSource, moveEstimate: { moveId: 'move-1', moveOutDate: '2026-11-01', moveInDate: '2026-11-14' } };
    renderEditor({ editEstimateId: 'est-move' });
    await screen.findByTestId('move-estimate-edit-banner');
    expect(screen.queryByRole('button', { name: 'Add another property for this customer' })).not.toBeInTheDocument();
  });

  it('an ordinary reopened estimate sends neither field and shows no banner', async () => {
    renderEditor({ editEstimateId: 'est-move' });
    await screen.findByDisplayValue('QA Contact');
    expect(screen.queryByTestId('move-estimate-edit-banner')).toBeNull();
    // The control for the move case above: an ordinary estimate keeps the group action.
    expect(screen.getByRole('button', { name: 'Add another property for this customer' })).toBeInTheDocument();
    const options = await generate();
    expect(options).not.toHaveProperty('moveEstimateId');
    expect(options).not.toHaveProperty('moveId');
    // A reopened estimate names its own customer and never a lead.
    expect(calculateBodies.at(-1)).not.toHaveProperty('lead');
  });

  // A builder that holds only a lead is saved for the lead's customer (the save reads the lead and the typed
  // contact). The preview gets the same three values, so the returning-customer rule reads that customer's visits
  // before the save does. They ride outside `options`, which are stored and replayed.
  it('a lead-only builder sends its lead and typed contact to the preview, outside the stored options', async () => {
    renderEditor({ initialLeadId: 'lead-1', initialCustomerName: 'QA Contact', initialCustomerPhone: '(941) 555-0100', initialAddress: '123 Palm Ave, Venice, FL 34285' });
    fireEvent.change(await screen.findByLabelText('Home Sq Ft'), { target: { value: '2000' } });
    const options = await generate();
    expect(calculateBodies.at(-1).lead).toEqual({ leadId: 'lead-1', customerPhone: '(941) 555-0100', customerEmail: '' });
    expect(options.existingCustomerId).toBeNull();
    expect(options).not.toHaveProperty('leadId');
  });

  // Returning-customer rule (GATE_RETURNING_SETUP_FEE_GAP): the preview says why the $99 is gone, so staff do not
  // add it back by hand. An admin sees the visit date; a technician's preview carries only the rule's name.
  it('a preview that waives the fee for a returning customer says so, with the visit date only when the server sent it', async () => {
    const waiver = { rule: 'returning_customer_gap', family: 'pest_control', lastCompletedVisitDate: '2026-08-21', gapDays: 95, windowDays: 121 };
    let previewWaiver = waiver;
    fetch.mockImplementation((url) => {
      const path = String(url);
      if (path.endsWith('/edit-source')) return response(currentEdit);
      if (path.endsWith('/calculate-estimate')) return response({ ...structuredClone(result), returningSetupFeeWaiver: previewWaiver });
      if (path.includes('/discounts')) return response([]);
      return response({});
    });
    renderEditor({ editEstimateId: 'est-move' });
    await screen.findByDisplayValue('QA Contact');
    expect(screen.queryByTestId('returning-setup-fee-banner')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    const banner = await screen.findByTestId('returning-setup-fee-banner');
    expect(banner).toHaveTextContent('Returning customer. The $99 setup fee is waived. Last plan visit Aug 21, 2026, 95 days ago. The fee comes back after 121 days.');

    previewWaiver = { rule: 'returning_customer_gap' };
    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(screen.getByTestId('returning-setup-fee-banner').textContent).toBe('Returning customer. The $99 setup fee is waived.'));
  });

  it('a new new-home estimate sends moveId (never moveEstimateId) and the banner dates read as calendar dates', async () => {
    renderEditor({ moveId: 'move-1', initialCustomerId: 'cust-1' });
    const banner = await screen.findByTestId('move-estimate-banner');
    await waitFor(() => expect(banner).toHaveTextContent('Move-out Nov 1, 2026 · Move-in Nov 14, 2026'));
    await screen.findByDisplayValue('123 Palm Ave, Venice, FL 34285');
    // The new house is measured again: the seed leaves the size blank.
    expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(null);
    fireEvent.change(screen.getByLabelText('Home Sq Ft'), { target: { value: '2000' } });
    const options = await generate();
    expect(options.moveId).toBe('move-1');
    expect(options).not.toHaveProperty('moveEstimateId');
  });

  it.each(['Try again', 'Start a normal estimate instead'])('a move that fails to load keeps Generate off until "%s"', async (choice) => {
    let attempts = 0;
    const base = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => {
      const path = String(url);
      if (path.endsWith('/calculate-estimate')) return base(url, opts);
      if (path.endsWith('/estimate-source')) {
        attempts += 1;
        return attempts === 1 ? response({ error: 'Could not load the move for an estimate' }, 500) : response(moveSource);
      }
      if (path.includes('/discounts')) return response([]);
      return response({});
    });
    const onStartNew = vi.fn();
    renderEditor({ moveId: 'move-1', initialCustomerId: 'cust-1', onStartNew });
    const banner = await screen.findByTestId('move-estimate-banner');
    await waitFor(() => expect(banner).toHaveTextContent('Could not load the move for an estimate'));
    expect(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Customer-visible notes'), { target: { value: 'Typed while the move failed' } });
    fireEvent.click(screen.getByRole('button', { name: choice }));
    if (choice === 'Try again') {
      await screen.findByDisplayValue('123 Palm Ave, Venice, FL 34285');
      expect(attempts).toBe(2);
    } else {
      expect(onStartNew).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('move-estimate-banner')).toBeNull();
      expect(attempts).toBe(1);
    }
    expect(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ })).not.toBeDisabled();
    // Either way the quote stays with the customer, and text typed before the choice is kept.
    if (choice !== 'Try again') expect(screen.getByLabelText('Customer-visible notes')).toHaveValue('Typed while the move failed');
    fireEvent.change(screen.getByLabelText('Home Sq Ft'), { target: { value: '2000' } });
    const options = await generate();
    expect(options.existingCustomerId).toBe('cust-1');
    expect(options.moveId).toBe(choice === 'Try again' ? 'move-1' : undefined);
  });
});
