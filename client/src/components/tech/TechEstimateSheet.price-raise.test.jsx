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
    expect(screen.getByText('List raised +$20.00 / visit')).toBeInTheDocument();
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

  it('distinguishes confirmed active-plan notice from unverified coverage notice', async () => {
    reply('POST /price', 200, {
      ...LIST_PREVIEW,
      raisableLines: [
        { service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 135, currentPrice: 135, raisable: false, blockedReason: 'active_plan' },
        { service: 'mosquito', label: 'Mosquito Program', unit: 'per_application', listPrice: 75, currentPrice: 75, raisable: false, blockedReason: 'coverage_unavailable' },
      ],
    });
    render(<TechEstimateSheet setup={SETUP_WITH_RAISE} service={VISIT} onClose={() => {}} onHandOff={() => {}} />);
    fireEvent.click(screen.getByLabelText('Recurring pest control'));
    fireEvent.click(screen.getByRole('button', { name: 'Get price' }));
    await screen.findByText(/Active plan on file/);
    expect(screen.getByText(/Could not confirm existing plan coverage — price raises are disabled on this line\./)).toBeInTheDocument();
    expect(screen.queryByLabelText('New price for Pest Control')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('New price for Mosquito Program')).not.toBeInTheDocument();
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

  it('requires settling measured fact edits before raising a price so neither edit is dropped and target prices never drift', async () => {
    reply('POST /price', 200, LIST_PREVIEW);
    reply('POST /price', 200, {
      ...LIST_PREVIEW,
      lines: [{ label: 'Pest Control', monthly: 46.67, annual: 560, perApp: 140 }],
      raisableLines: [{ service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 140, currentPrice: 140, raisable: true }],
      facts: { ...LIST_PREVIEW.facts, homeSqFt: { value: 2200, source: 'technician' } },
      officeFirst: { required: true, reasons: ['changed_fact:homeSqFt'] },
      digest: 'c'.repeat(64),
    });
    reply('POST /price', 200, {
      ...RAISED_PREVIEW,
      lines: [{ label: 'Pest Control', monthly: 51.67, annual: 620, perApp: 155, priceRaised: true, priceRaiseAmount: 15 }],
      raisableLines: [
        { service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 140, currentPrice: 155, raisable: true, raiseAmount: 15, reason: 'Heavy pressure' },
      ],
      facts: { ...LIST_PREVIEW.facts, homeSqFt: { value: 2200, source: 'technician' } },
      officeFirst: { required: true, reasons: ['changed_fact:homeSqFt'] },
    });

    render(<TechEstimateSheet setup={SETUP_WITH_RAISE} service={VISIT} onClose={() => {}} onHandOff={() => {}} />);
    fireEvent.click(screen.getByLabelText('Recurring pest control'));
    fireEvent.click(screen.getByRole('button', { name: 'Get price' }));
    await screen.findByText('Raise price (optional)');

    // Open a raise draft first, then open a measured fact edit -> BOTH Update price buttons are disabled.
    fireEvent.change(screen.getByLabelText('New price for Pest Control'), { target: { value: '155' } });
    fireEvent.click(screen.getByRole('button', { name: 'Heavy pressure' }));
    fireEvent.click(screen.getByRole('button', { name: 'Change home size' }));
    fireEvent.change(screen.getByLabelText('New home size'), { target: { value: '2200' } });

    const updateButtons = screen.getAllByRole('button', { name: 'Update price' });
    expect(updateButtons).toHaveLength(2);
    expect(updateButtons[0]).toBeDisabled();
    expect(updateButtons[1]).toBeDisabled();
    expect(screen.getByLabelText('New price for Pest Control')).toBeDisabled();
    expect(screen.getByText(/Update or cancel your measured fact change first/i)).toBeInTheDocument();

    // Cancel the unsaved raise -> Fact Update price unlocks, reprices the new $140 list price cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const factUpdate = screen.getByRole('button', { name: 'Update price' });
    expect(factUpdate).toBeEnabled();
    fireEvent.click(factUpdate);
    await screen.findByText('$140.00 per visit');

    // Now enter $155 against the updated $140 list -> sends exact +$15 raise (never stale +$20!).
    fireEvent.change(screen.getByLabelText('New price for Pest Control'), { target: { value: '155' } });
    expect(screen.getByText('+$15.00 / visit above list')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Heavy pressure' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update price' }));
    await screen.findByText('List raised +$15.00 / visit');

    const priceReqs = calls.filter((c) => c.path === '/price');
    expect(priceReqs[1].body).toEqual({ visitId: 'visit-1', services: ['PEST'], facts: { homeSqFt: 2200 } });
    expect(priceReqs[2].body).toEqual({
      visitId: 'visit-1',
      services: ['PEST'],
      facts: { homeSqFt: 2200 },
      priceRaises: { pest_control: { raiseAmount: 15, reason: 'Heavy pressure' } },
    });

    // Updating a measured fact AFTER a raise was applied clears priceRaises and prompts reconfirmation.
    reply('POST /price', 200, {
      ...LIST_PREVIEW,
      lines: [{ label: 'Pest Control', monthly: 48.33, annual: 580, perApp: 145 }],
      raisableLines: [{ service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 145, currentPrice: 145, raisable: true }],
      facts: { ...LIST_PREVIEW.facts, homeSqFt: { value: 2600, source: 'technician' } },
      officeFirst: { required: true, reasons: ['changed_fact:homeSqFt'] },
      digest: 'd'.repeat(64),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Change home size' }));
    fireEvent.change(screen.getByLabelText('New home size'), { target: { value: '2600' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update price' }));
    await screen.findByText(/Measured facts updated\. Review the new list prices/i);
    expect(calls.filter((c) => c.path === '/price')[3].body).toEqual({
      visitId: 'visit-1',
      services: ['PEST'],
      facts: { homeSqFt: 2600 },
    });
  });

  it('clears raises and requires reconfirmation if list price moves during reprice OR on 409 price_changed save', async () => {
    const MOVED_LIST = {
      ...LIST_PREVIEW,
      lines: [{ label: 'Pest Control', monthly: 48.33, annual: 580, perApp: 145 }],
      raisableLines: [{ service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 145, currentPrice: 145, raisable: true }],
      digest: 'e'.repeat(64),
    };
    const MOVED_RAISED = {
      ...MOVED_LIST,
      lines: [{ label: 'Pest Control', monthly: 55, annual: 660, perApp: 165, priceRaised: true, priceRaiseAmount: 20 }],
      raisableLines: [{ service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 145, currentPrice: 165, raisable: true, raiseAmount: 20, reason: 'Heavy pressure' }],
      digest: 'f'.repeat(64),
    };
    // 1) Initial list ($135), 2) Reprice with +$20 comes back against moved list ($145 -> $165), 3) Automatic clean list reprice ($145).
    reply('POST /price', 200, LIST_PREVIEW);
    reply('POST /price', 200, MOVED_RAISED);
    reply('POST /price', 200, MOVED_LIST);

    render(<TechEstimateSheet setup={SETUP_WITH_RAISE} service={VISIT} onClose={() => {}} onHandOff={() => {}} />);
    fireEvent.click(screen.getByLabelText('Recurring pest control'));
    fireEvent.click(screen.getByRole('button', { name: 'Get price' }));
    await screen.findByText('$135.00 per visit');

    fireEvent.change(screen.getByLabelText('New price for Pest Control'), { target: { value: '155' } });
    fireEvent.click(screen.getByRole('button', { name: 'Heavy pressure' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update price' }));

    // Silent $155 -> $165 drift is prevented: drops raise, shows $145 list price + reconfirmation notice.
    await screen.findByText('List prices changed. Check the new list prices and re-enter any price raise.');
    expect(screen.getByText('$145.00 per visit')).toBeInTheDocument();
    expect(screen.getByLabelText('New price for Pest Control')).toHaveValue('');
    const priceCalls = calls.filter((c) => c.path === '/price');
    expect(priceCalls[2].body.priceRaises).toBeUndefined();

    // Now re-enter raise (+$10 -> $155), then save hits 409 price_changed -> also strips priceRaises on retry!
    const REENTERED_RAISED = {
      ...MOVED_LIST,
      lines: [{ label: 'Pest Control', monthly: 51.67, annual: 620, perApp: 155, priceRaised: true, priceRaiseAmount: 10 }],
      raisableLines: [{ service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 145, currentPrice: 155, raisable: true, raiseAmount: 10, reason: 'Heavy pressure' }],
      digest: '1'.repeat(64),
    };
    const NEWER_LIST = {
      ...LIST_PREVIEW,
      lines: [{ label: 'Pest Control', monthly: 50, annual: 600, perApp: 150 }],
      raisableLines: [{ service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 150, currentPrice: 150, raisable: true }],
      digest: '2'.repeat(64),
    };
    reply('POST /price', 200, REENTERED_RAISED);
    reply('POST /', 409, { error: 'The price changed. Price it again.', code: 'price_changed' });
    reply('POST /price', 200, NEWER_LIST);

    fireEvent.change(screen.getByLabelText('New price for Pest Control'), { target: { value: '155' } });
    fireEvent.click(screen.getByRole('button', { name: 'Heavy pressure' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update price' }));
    await screen.findByText('List raised +$10.00 / visit');

    fireEvent.click(screen.getByRole('button', { name: 'Save estimate' }));
    await screen.findByText('$150.00 per visit');
    expect(screen.getByText('List prices changed. Check the new list prices and re-enter any price raise.')).toBeInTheDocument();
    const after409Price = calls.filter((c) => c.path === '/price').at(-1);
    expect(after409Price.body.priceRaises).toBeUndefined();
  });

  it('catches a 1-cent list-price shift ($135 -> $135.01) via integer cents comparison', async () => {
    const ONE_CENT_LIST = {
      ...LIST_PREVIEW,
      lines: [{ label: 'Pest Control', monthly: 45, annual: 540.04, perApp: 135.01 }],
      raisableLines: [{ service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 135.01, currentPrice: 135.01, raisable: true }],
      digest: '3'.repeat(64),
    };
    const ONE_CENT_RAISED = {
      ...ONE_CENT_LIST,
      lines: [{ label: 'Pest Control', monthly: 51.67, annual: 620.04, perApp: 155.01, priceRaised: true, priceRaiseAmount: 20 }],
      raisableLines: [{ service: 'pest_control', label: 'Pest Control', unit: 'per_application', listPrice: 135.01, currentPrice: 155.01, raisable: true, raiseAmount: 20, reason: 'Heavy pressure' }],
      digest: '4'.repeat(64),
    };
    reply('POST /price', 200, LIST_PREVIEW);
    reply('POST /price', 200, ONE_CENT_RAISED);
    reply('POST /price', 200, ONE_CENT_LIST);

    render(<TechEstimateSheet setup={SETUP_WITH_RAISE} service={VISIT} onClose={() => {}} onHandOff={() => {}} />);
    fireEvent.click(screen.getByLabelText('Recurring pest control'));
    fireEvent.click(screen.getByRole('button', { name: 'Get price' }));
    await screen.findByText('$135.00 per visit');

    fireEvent.change(screen.getByLabelText('New price for Pest Control'), { target: { value: '155' } });
    fireEvent.click(screen.getByRole('button', { name: 'Heavy pressure' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update price' }));

    await screen.findByText('List prices changed. Check the new list prices and re-enter any price raise.');
    expect(screen.getByText('$135.01 per visit')).toBeInTheDocument();
  });
});
