// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';

vi.mock('../../components/admin/EstimateSendDialog', () => ({ useEstimateSend: () => vi.fn() }));

const ADDRESS = '300 Example Court, Venice, FL 34285';
const pestLine = (extra = {}) => ({ service: 'pest_control', name: 'Pest Control', mo: 50, annual: 600, ...extra });
const resultWith = (line) => ({
  recurring: { tier: 'Bronze', grandTotal: 50, annualAfterDiscount: 600, services: [line] },
  oneTime: { total: 0, items: [] }, results: {}, totals: { year2mo: 50, year1: 600 },
});
const RESULT = resultWith(pestLine());
// A condo record carrying the development's parcel (unit_parcel flag).
const CONDO_ON_DEVELOPMENT_PARCEL = {
  homeSqFt: 1100, lotSqFt: 400000, stories: 1, propertyType: 'Condo',
  fieldVerifyFlags: [{ field: 'lotSize', scope: 'unit_parcel', priority: 'HIGH', reason: 'development parcel' }],
};
const HOUSE = { homeSqFt: 2400, lotSqFt: 9000, stories: 2, propertyType: 'Single Family' };

function jsonResponse(body) {
  return {
    ok: true, status: 200, json: async () => body,
    clone() { return this; }, text: async () => JSON.stringify(body),
  };
}

let fetchMock;
let editSource;
beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'qa-token');
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  editSource = null;
  fetchMock = vi.fn((url) => {
    const path = String(url);
    if (path.endsWith('/calculate-estimate')) return Promise.resolve(jsonResponse(structuredClone(RESULT)));
    if (path.endsWith('/edit-source')) return Promise.resolve(jsonResponse(structuredClone(editSource)));
    if (path.includes('/discounts')) return Promise.resolve(jsonResponse([]));
    return Promise.resolve(jsonResponse({}));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const callsTo = (suffix) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(suffix));
const reviewAndSend = () => screen.getByRole('button', { name: 'Review and send', exact: true });
const NOTICE = /Generate the estimate again before saving or sending/;

function reopen(inputs, engineProfile, result = RESULT) {
  editSource = {
    id: 'qa-legacy-estimate', status: 'draft', editable: true, editVersion: 'qa-version',
    customerName: 'QA Contact', address: ADDRESS, inputs, engineProfile, result,
  };
  render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa-legacy-estimate" /></MemoryRouter>);
}

describe('reopening an estimate saved before the lookup guards', () => {
  it('clears the development lot the lookup filled in and refuses the stored price until regenerated', async () => {
    reopen({ svcPest: true, homeSqFt: '1100', lotSqFt: '400000', stories: '1' }, CONDO_ON_DEVELOPMENT_PARCEL);
    expect(await screen.findByText(/Removed values the lookup filled in: lot size\./)).toBeInTheDocument();
    expect(screen.getByLabelText('Lot Sq Ft')).toHaveValue(null);
    expect(reviewAndSend()).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(callsTo('/calculate-estimate')).toHaveLength(1));
    expect(JSON.parse(callsTo('/calculate-estimate')[0][1].body).profile.lotSqFt).toBe(0);
    await waitFor(() => expect(screen.queryByText(NOTICE)).not.toBeInTheDocument());
  });

  it('keeps a lot the operator typed, and the stored price with it', async () => {
    reopen(
      { svcPest: true, homeSqFt: '1100', lotSqFt: '1500', stories: '1', _lotSqFtEdited: true, _manualFields: ['lotSqFt'] },
      CONDO_ON_DEVELOPMENT_PARCEL,
    );
    await waitFor(() => expect(screen.getByLabelText('Lot Sq Ft')).toHaveValue(1500));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(reviewAndSend()).toBeEnabled();
  });

  it('refuses a stored price the engine guessed at a 2,000 sq ft house', async () => {
    reopen({ svcPest: true, homeSqFt: '', lotSqFt: '9000', stories: '1' }, HOUSE, resultWith(pestLine({ footprintWasDefaulted: true })));
    expect(await screen.findByText(/a guess at a 2,000 sq ft house — enter home sq ft\./)).toBeInTheDocument();
    expect(screen.getByLabelText('Lot Sq Ft')).toHaveValue(9000);
    expect(reviewAndSend()).toBeDisabled();
  });

  it('asks an association aggregate for stories, not home sq ft (codex r1 P2)', async () => {
    reopen({ svcPest: true, homeSqFt: '48000', lotSqFt: '90000', stories: '1' },
      { ...HOUSE, homeSqFt: 48000, footprintUnknown: true }, resultWith(pestLine({ footprintWasDefaulted: true })));
    expect(await screen.findByText(/a guess at the home's footprint — enter the number of stories\./)).toBeInTheDocument();
    expect(reviewAndSend()).toBeDisabled();
  });

  it('restores a clean estimate as saved', async () => {
    reopen({ svcPest: true, homeSqFt: '2400', lotSqFt: '9000', stories: '2' }, HOUSE);
    await waitFor(() => expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(2400));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(reviewAndSend()).toBeEnabled();
  });
});

// Owner 2026-11-18: talstar_p / bifen_it became LESCO Crosscheck Plus under the same keys, so a pre-slab label check saved
// before the swap was made for the earlier bottle.
describe('reopening a bifenthrin pre-slab estimate saved before the Crosscheck Plus swap', () => {
  const PRESLAB = { svcPreslab: true, preslabSqft: '4500', preslabProductKey: 'talstar_p', preslabLabelConfirmed: true, homeSqFt: '2400', lotSqFt: '9000', stories: '2' };
  const labelCheck = () => screen.getByLabelText('Label rate and finished dilution confirmed');

  it('clears the label check, says why, and sends it unchecked on regenerate', async () => {
    reopen(PRESLAB, HOUSE);
    expect(await screen.findByText(/pre-slab label check was for the earlier bifenthrin bottle/)).toBeInTheDocument();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(labelCheck()).not.toBeChecked();
    expect(reviewAndSend()).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(callsTo('/calculate-estimate')).toHaveLength(1));
    // The form now carries the Crosscheck Plus bottle mark, so a check ticked again counts on the server and on its replay.
    expect(JSON.parse(callsTo('/calculate-estimate')[0][1].body).options)
      .toMatchObject({ preslabLabelConfirmed: false, bifenthrinLabelBottle: 'lesco_crosscheck_plus' });
  });

  it('restores a saved alias as its option key, so the picker and the panel name the bottle the engine prices', async () => {
    reopen({ ...PRESLAB, preslabProductKey: 'talak' }, HOUSE);
    expect(await screen.findByText(/pre-slab label check was for the earlier bifenthrin bottle/)).toBeInTheDocument();
    expect(document.getElementById('estimate-preslabProductKey')).toHaveValue('talstar_p');
    expect(labelCheck()).not.toBeChecked();
    expect(screen.getAllByText(/LESCO Crosscheck Plus, EPA 10404-120/).length).toBeGreaterThan(0);
  });

  it('keeps a label check the form made for Crosscheck Plus', async () => {
    reopen({ ...PRESLAB, _bifenthrinLabelBottle: 'lesco_crosscheck_plus' }, HOUSE);
    await waitFor(() => expect(labelCheck()).toBeChecked());
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(reviewAndSend()).toBeEnabled();
  });

  // A saved null or an earlier bottle's mark never rides along: the reopened form carries today's mark, so the check the operator
  // ticks again counts on the server, also when the saved box was already clear (pre-push audit 22).
  it.each([
    ['a null mark, its check cleared', { ...PRESLAB, _bifenthrinLabelBottle: null }, true],
    ["an earlier bottle's mark, its box already clear", { ...PRESLAB, preslabLabelConfirmed: false, _bifenthrinLabelBottle: 'atticus_talak' }, false],
  ])('reopens %s with the Crosscheck Plus mark, and a check ticked again is sent for it', async (_label, inputs, cleared) => {
    reopen(inputs, HOUSE);
    if (cleared) expect(await screen.findByText(/pre-slab label check was for the earlier bifenthrin bottle/)).toBeInTheDocument();
    await waitFor(() => expect(labelCheck()).not.toBeChecked());
    fireEvent.click(labelCheck());
    await waitFor(() => expect(labelCheck()).toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(callsTo('/calculate-estimate')).toHaveLength(1));
    expect(JSON.parse(callsTo('/calculate-estimate')[0][1].body).options)
      .toMatchObject({ preslabLabelConfirmed: true, bifenthrinLabelBottle: 'lesco_crosscheck_plus' });
  });

  // A deselected service keeps its fields. Its earlier-bottle check is cleared, but the saved price, which does not include that
  // service, stays current (pre-push audit 29).
  it('clears the check of a deselected pre-slab service and keeps a pest-only estimate sendable', async () => {
    reopen({ svcPest: true, homeSqFt: '2400', lotSqFt: '9000', stories: '2', preslabProductKey: 'talstar_p', preslabLabelConfirmed: true }, HOUSE);
    await waitFor(() => expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(2400));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(screen.queryByText(/label check was for the earlier bifenthrin bottle/)).not.toBeInTheDocument();
    expect(reviewAndSend()).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(callsTo('/calculate-estimate')).toHaveLength(1));
    expect(JSON.parse(callsTo('/calculate-estimate')[0][1].body).options)
      .toMatchObject({ preslabLabelConfirmed: false, bifenthrinLabelBottle: 'lesco_crosscheck_plus' });
  });

  it('clears a label check when another product is chosen, so a check is never carried to a bottle it was not made for', async () => {
    reopen({ ...PRESLAB, preslabProductKey: 'termidor_sc', _bifenthrinLabelBottle: 'lesco_crosscheck_plus' }, HOUSE);
    await waitFor(() => expect(labelCheck()).toBeChecked());
    fireEvent.change(document.getElementById('estimate-preslabProductKey'), { target: { value: 'talstar_p' } });
    await waitFor(() => expect(labelCheck()).not.toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(callsTo('/calculate-estimate')).toHaveLength(1));
    const options = JSON.parse(callsTo('/calculate-estimate')[0][1].body).options;
    expect(options).toMatchObject({ preslabProductKey: 'talstar_p', preslabLabelConfirmed: false, bifenthrinLabelBottle: 'lesco_crosscheck_plus' });
  });
});

// The trenching box reads "Label rate and treatment depth confirmed": a check is for the rate and depth it was ticked for (pre-push audit 9).
describe('the treatment depth of a quote saved without one', () => {
  const TRENCH = { svcTrenching: true, trenchingPerimeterLF: '240', trenchingProductKey: 'taurus_sc' };
  const saved = (line) => ({ ...RESULT, oneTime: { total: 2400, items: [{ service: 'trenching', name: 'Trenching', price: 2400, ...line }] } });
  const depth = () => document.getElementById('estimate-trenchingDepthFt');

  it.each([
    ['a line older than the depth price reopens at 6 in', {}, saved({ trenchDepthFt: 1 }), '0.5'],
    ['a line that priced a depth reopens at it', {}, saved({ trenchDepthFt: 1, trenchDepthPriceMultiplier: 1.15 }), '1'],
    ['a saved depth stands', { trenchingDepthFt: '1.5' }, saved({}), '1.5'],
  ])('%s', async (_name, inputs, result, expected) => {
    reopen({ ...TRENCH, ...inputs }, HOUSE, result);
    await waitFor(() => expect(depth()).toHaveValue(expected));
  });
});

describe('the trenching label check', () => {
  const TRENCH = { svcTrenching: true, trenchingPerimeterLF: '240', trenchingProductKey: 'taurus_sc', trenchingLabelConfirmed: true, homeSqFt: '2400', lotSqFt: '9000', stories: '2' };
  const labelCheck = () => screen.getByLabelText('Label rate and treatment depth confirmed');

  it.each([
    ['application rate', 'estimate-trenchingApplicationRate', 'high'],
    ['treatment depth', 'estimate-trenchingDepthFt', '1.5'],
  ])('clears when the %s changes, and sends the quote unchecked', async (_name, id, value) => {
    reopen(TRENCH, HOUSE);
    await waitFor(() => expect(labelCheck()).toBeChecked());
    fireEvent.change(document.getElementById(id), { target: { value } });
    await waitFor(() => expect(labelCheck()).not.toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(callsTo('/calculate-estimate')).toHaveLength(1));
    expect(JSON.parse(callsTo('/calculate-estimate')[0][1].body).options).toMatchObject({ trenchingLabelConfirmed: false });
  });

  // Whether the bifenthrin high rate reduces the volume depends on the server's configured dilution, which the tool cannot see, so the
  // box never names a volume: the server's line names the label's conditions when it reduces the volume, and stays in review (pre-push
  // audit at the second push: a configured 1.5 fl oz high rate keeps the full volume).
  it('reads the same at every rate and product: the box makes no volume claim', async () => {
    reopen({ ...TRENCH, trenchingProductKey: 'talstar_p', _bifenthrinLabelBottle: 'lesco_crosscheck_plus' }, HOUSE);
    await waitFor(() => expect(labelCheck()).toBeChecked());
    fireEvent.change(document.getElementById('estimate-trenchingApplicationRate'), { target: { value: 'high' } });
    await waitFor(() => expect(labelCheck()).not.toBeChecked());
    expect(screen.queryByLabelText(/reduced volume/i)).not.toBeInTheDocument();
    expect(screen.getByText(/High rate requires label confirmation\./)).toBeInTheDocument();
  });

  // The server reads a saved "high_rate" as the high rate, so the reopen does too: the picker, the rate hint and the server agree, and
  // the saved price stays current (pre-push audit 31).
  it('reopens a saved rate alias as the high rate, its check kept', async () => {
    reopen({ ...TRENCH, trenchingProductKey: 'talstar_p', trenchingApplicationRate: 'high_rate', _bifenthrinLabelBottle: 'lesco_crosscheck_plus' }, HOUSE);
    await waitFor(() => expect(labelCheck()).toBeChecked());
    expect(document.getElementById('estimate-trenchingApplicationRate')).toHaveValue('high');
    expect(screen.getByText(/High rate requires label confirmation\./)).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(reviewAndSend()).toBeEnabled();
  });
});

describe('pre-slab large-slab advisory banner and warranty label in UI', () => {
  it('renders non-blocking >5,000 sf advisory, Taurus substitute text, and flat +$170 label off-gate (never +$200)', async () => {
    reopen({
      svcPreslab: true,
      preslabSqft: '13500',
      preslabProductKey: 'taurus_sc',
      preslabWarranty: 'EXTENDED',
      preslabLabelConfirmed: true,
      homeSqFt: '2400',
      lotSqFt: '9000',
      stories: '2',
    }, HOUSE);
    expect(await screen.findByText(/Large slab \(>5,000 sq ft\): verify footings, penetrations, pour count, final exterior perimeter, and commercial warranty terms before sending\./)).toBeInTheDocument();
    expect(reviewAndSend()).toBeEnabled();
    const warrantySelect = document.getElementById('estimate-preslabWarranty');
    expect(warrantySelect.textContent).toContain('Extended 5-yr (+$170)');
    expect(warrantySelect.textContent).not.toContain('+$200');
    const productSelect = document.getElementById('estimate-preslabProductKey');
    expect(productSelect.textContent).toContain('Taurus SC (or Navigator SC)');
  });

  it('scales Extended 5-yr option label to +$720 at 13,500 sf when lawn_pricing_v2 reports preSlabLargeRules: true', async () => {
    const baseImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, opts) => {
      if (String(url).includes('/admin/pricing-config/lawn_pricing_v2')) {
        return Promise.resolve(jsonResponse({ preSlabLargeRules: true }));
      }
      return baseImpl(url, opts);
    });
    reopen({
      svcPreslab: true,
      preslabSqft: '13500',
      preslabProductKey: 'taurus_sc',
      preslabWarranty: 'EXTENDED',
      preslabLabelConfirmed: true,
      homeSqFt: '2400',
      lotSqFt: '9000',
      stories: '2',
    }, HOUSE);
    await waitFor(() => {
      expect(document.getElementById('estimate-preslabWarranty')?.textContent).toContain('Extended 5-yr (+$720)');
    });
  });
});

// The hidden Perimeter LF (trenching) box: the server counts termite bait on a typed one, never on the lookup's own fill.
describe('the perimeter a lookup filled in', () => {
  it.each([['the lookup filled', true], ['staff typed', false]])('tells the server whether %s it', async (_name, auto) => {
    reopen({ svcTermiteBait: true, termiteFootprintSqFt: '1677', trenchingPerimeterLF: '205', _trenchingPerimeterAuto: auto, homeSqFt: '1677', lotSqFt: '9000', stories: '1' }, HOUSE);
    const footprint = await waitFor(() => { const box = document.getElementById('estimate-termiteFootprintSqFt'); expect(box).toHaveValue(1677); return box; });
    fireEvent.change(footprint, { target: { value: '2600' } });
    fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
    await waitFor(() => expect(callsTo('/calculate-estimate')).toHaveLength(1));
    expect(JSON.parse(callsTo('/calculate-estimate')[0][1].body).options)
      .toMatchObject({ termiteFootprintSqFt: 2600, trenchingPerimeterLF: 205, trenchingPerimeterEstimated: auto });
  });
});
