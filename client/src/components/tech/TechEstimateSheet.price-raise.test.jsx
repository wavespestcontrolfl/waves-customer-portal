// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false }));
vi.mock('./fieldPortal', () => ({ useFieldPortalClass: () => '' }));
vi.mock('../../hooks/useModalFocus', () => ({ default: () => ({ current: null }) }));
vi.mock('../../hooks/useIsMobile', () => ({ default: () => true }));
vi.mock('../../lib/adminAuth', () => ({ getAdminAuthToken: () => 'token' }));

import TechEstimateSheet from './TechEstimateSheet';
import useTechEstimateSetup from './useTechEstimates';

const SETUP_WITH_RAISE = {
  oneTimeHoldDollars: 1000,
  canRaisePrices: true,
  services: [
    { key: 'PEST', label: 'Recurring pest control', category: 'pest' },
    { key: 'MOSQUITO', label: 'Mosquito program', category: 'mosquito' },
  ],
};
const VISIT = { id: 'visit-1', customer_id: 'customer-1', customerName: 'Sample Customer', address: '100 Sample St' };
const DIGEST_LIST = 'a'.repeat(64);
const DIGEST_RAISED = 'b'.repeat(64);

const LIST_PREVIEW = {
  lines: [{ label: 'Pest Control', monthly: 45, annual: 540, perApp: 135 }],
  raisableLines: [
    { service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 135, currentPrice: 135, raisable: true },
  ],
  monthlyTotal: 45,
  annualTotal: 540,
  oneTimeTotal: 0,
  facts: { homeSqFt: { value: 1800, source: 'lookup' }, lotSqFt: { value: 9000, source: 'lookup' }, stories: { value: 1, source: 'lookup' } },
  officeFirst: { required: false, reasons: [] },
  digest: DIGEST_LIST,
};

const RAISED_PREVIEW = {
  lines: [{ label: 'Pest Control', monthly: 51.67, annual: 620, perApp: 155, priceRaised: true, priceRaiseAmount: 20 }],
  raisableLines: [
    { service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 135, currentPrice: 155, raisable: true, raiseAmount: 20, reason: 'Heavy pressure' },
  ],
  monthlyTotal: 51.67,
  annualTotal: 620,
  oneTimeTotal: 0,
  facts: LIST_PREVIEW.facts,
  officeFirst: { required: false, reasons: [] },
  digest: DIGEST_RAISED,
};

let calls;
let replies;
function reply(key, status, body) { (replies[key] = replies[key] || []).push({ status, body }); }

beforeEach(() => {
  calls = [];
  replies = {};
  let n = 0;
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`);
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    const path = String(url).replace('/api/tech/estimates', '') || '/';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path, body });
    const next = (replies[`${method} ${path}`] || []).shift() || { status: 200, body: {} };
    return { ok: next.status < 400, status: next.status, json: async () => next.body };
  }));
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('TechEstimateSheet upward-only price raises', () => {
  it('hides Raise price card when setup.canRaisePrices is false', async () => {
    reply('POST /price', 200, LIST_PREVIEW);
    render(<TechEstimateSheet setup={{ ...SETUP_WITH_RAISE, canRaisePrices: false }} service={VISIT} onClose={() => {}} onHandOff={() => {}} />);
    fireEvent.click(screen.getByLabelText('Recurring pest control'));
    fireEvent.click(screen.getByRole('button', { name: 'Get price' }));
    await screen.findByText('This estimate is ready. Save it.');
    expect(screen.getByText('$135.00 per visit')).toBeInTheDocument();
    expect(screen.queryByText('Raise price (optional)')).not.toBeInTheDocument();
  });

  it('enforces upward-only price raises, requires an internal reason, updates price with no office hold, and saves cleanly', async () => {
    reply('POST /price', 200, LIST_PREVIEW);
    reply('POST /price', 200, RAISED_PREVIEW);
    reply('POST /', 200, { id: 'est-raised-1', status: 'draft', ...RAISED_PREVIEW });

    render(<TechEstimateSheet setup={SETUP_WITH_RAISE} service={VISIT} onClose={() => {}} onHandOff={() => {}} />);
    fireEvent.click(screen.getByLabelText('Recurring pest control'));
    fireEvent.click(screen.getByRole('button', { name: 'Get price' }));
    await screen.findByText('Raise price (optional)');
    expect(screen.getByText('$135.00 per visit')).toBeInTheDocument();

    // Lowering or equal to list price is rejected inline and disables Update price + Save estimate.
    const priceInput = screen.getByLabelText('New price for Pest Control');
    fireEvent.change(priceInput, { target: { value: '125' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/only raise a price/i);
    expect(screen.getByRole('button', { name: 'Update price' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save estimate' })).toBeDisabled();

    // Raising without reason prompts for internal reason.
    fireEvent.change(priceInput, { target: { value: '155' } });
    expect(screen.getByText('+$20.00 / visit above list')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/internal reason/i);
    expect(screen.getByRole('button', { name: 'Update price' })).toBeDisabled();

    // Picking a quick reason chip clears error and enables Update price.
    fireEvent.click(screen.getByRole('button', { name: 'Heavy pressure' }));
    const updateBtn = screen.getByRole('button', { name: 'Update price' });
    expect(updateBtn).toBeEnabled();
    fireEvent.click(updateBtn);

    await screen.findByText('$155.00 per visit');
    expect(screen.getByText('Raised +$20.00 / visit')).toBeInTheDocument();
    // No office-approval hold on tech raises!
    expect(screen.getByText('This estimate is ready. Save it.')).toBeInTheDocument();
    expect(screen.queryByText('The office checks this one first.')).not.toBeInTheDocument();

    const priceReqs = calls.filter((c) => c.path === '/price');
    expect(priceReqs[1].body.priceRaises).toEqual({
      pest_control: { raiseAmount: 20, reason: 'Heavy pressure' },
    });

    // Save sends the exact priceRaises + fresh digest and offers immediate send.
    fireEvent.click(screen.getByRole('button', { name: 'Save estimate' }));
    await screen.findByText('Saved. Send it now, or later from My estimates.');
    const saveReq = calls.find((c) => c.method === 'POST' && c.path === '/');
    expect(saveReq.body.priceRaises).toEqual({
      pest_control: { raiseAmount: 20, reason: 'Heavy pressure' },
    });
    expect(saveReq.body.digest).toBe(DIGEST_RAISED);
  });

  it('shows active-plan notice instead of a raise input when a line is blocked by an existing plan', async () => {
    reply('POST /price', 200, {
      ...LIST_PREVIEW,
      raisableLines: [
        { service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 135, currentPrice: 135, raisable: false, blockedReason: 'active_plan' },
      ],
    });
    render(<TechEstimateSheet setup={SETUP_WITH_RAISE} service={VISIT} onClose={() => {}} onHandOff={() => {}} />);
    fireEvent.click(screen.getByLabelText('Recurring pest control'));
    fireEvent.click(screen.getByRole('button', { name: 'Get price' }));
    await screen.findByText(/Active plan on file/);
    expect(screen.queryByLabelText('New price for Pest Control')).not.toBeInTheDocument();
  });

  it('useTechEstimateSetup preserves canRaisePrices from GET /setup', async () => {
    reply('GET /setup', 200, {
      enabled: true,
      oneTimeHoldDollars: 1000,
      canRaisePrices: true,
      services: [{ key: 'PEST', label: 'Recurring pest control', category: 'general' }],
    });
    function Probe() {
      const setup = useTechEstimateSetup();
      return <div>{setup ? `raise:${String(setup.canRaisePrices)}` : 'loading'}</div>;
    }
    render(<Probe />);
    expect(await screen.findByText('raise:true')).toBeInTheDocument();
  });
});
