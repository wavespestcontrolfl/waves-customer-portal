// @vitest-environment jsdom
// The Fast Complete building blocks every sheet shares live in
// FastCompleteParts.jsx and hooks/useFastCompleteSubmit.js; the pest sheet
// still re-exports what other files imported from it. A pure-move guard for
// the lawn Fast Complete sheet to build on.
import { ProductWarningsProvider } from '../ProductWarnings';
import React from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import * as Parts from './FastCompleteParts';
import * as Sheet from './FastCompleteSheet';
import useFastCompleteSubmit, * as Submit from '../../hooks/useFastCompleteSubmit';

const PARTS = [
  'Chip', 'ChoiceSection', 'VisitNote', 'TipSection', 'useTipLibrary', 'techTipsOf', 'toggleInSet',
  'FastCompleteFrame', 'SheetHeader', 'SavedView', 'CompleteFooter', 'AmountEntry', 'OtherProductButton', 'useProductPicker',
  'visitChangedSinceSchedule', 'customerNameOf', 'CLOSED_VISIT_STATUSES',
  'AmountRow', 'ProductTileButton', 'usePhotoManager', 'withFreshStock', 'isSendableRateUnit', 'methodLabel', 'unitLabel',
];

describe('Fast Complete shared parts', () => {
  afterEach(cleanup);

  it.each(PARTS)('FastCompleteParts exports %s', (name) => {
    expect(Parts[name]).toBeDefined();
  });

  it('exports the submit hook and its failure helpers', () => {
    expect(typeof useFastCompleteSubmit).toBe('function');
    expect(typeof Submit.completionFailureOutcome).toBe('function');
    expect(typeof Submit.outcomeMessage).toBe('function');
    expect(typeof Submit.genIdempotencyKey).toBe('function');
  });

  it('keeps the pest sheet import path for isSendableRateUnit', () => {
    expect(Sheet.isSendableRateUnit).toBe(Parts.isSendableRateUnit);
    expect(Sheet.isSendableRateUnit('Fl_Oz ')).toBe(true);
    expect(Sheet.isSendableRateUnit('ml')).toBe(false);
    expect(Sheet.isSendableRateUnit('percent_solution')).toBe(false);
  });

  it('classifies failures into the four outcomes', () => {
    const { completionFailureOutcome } = Submit;
    expect(completionFailureOutcome({ status: 409, code: 'service_already_completed' })).toBe('saved');
    expect(completionFailureOutcome({ status: 500 })).toBe('retry');
    expect(completionFailureOutcome({ status: 409, code: 'report_rules_review' })).toBe('terminal');
    expect(completionFailureOutcome({ status: 409, code: 'report_rules_review' }, { confirmable: true })).toBe('confirm');
  });

  it('names methods the way the sheets did', () => {
    expect(Parts.methodLabel('granular_broadcast')).toBe('Granular broadcast');
    expect(Parts.unitLabel('fl_oz')).toBe('fl oz');
  });

  it('renders a product tile with its aria props and nothing about stock', () => {
    const row = { name: 'Taurus SC', active: true, added: false, product: { inventory_on_hand: 0, inventory_unit: 'oz' } };
    render(<Parts.ProductTileButton row={row} detail="4 fl oz" ariaProps={{ 'aria-pressed': true }} onClick={() => {}} />);
    const tile = screen.getByRole('button', { name: /Taurus SC/ });
    expect(tile.getAttribute('aria-pressed')).toBe('true');
    expect(tile.textContent).toContain('4 fl oz');
    expect(tile.textContent).not.toContain('in stock');
  });

  // The lawn sheet records no typed rate and gives AmountRow no rate unit; every
  // other sheet still gets today's rate box, label-max warning and all.
  it('AmountRow shows its rate box and label-max warning when given a rate unit, and neither when not', () => {
    const row = { name: 'Taurus SC', totalAmount: '4', amountUnit: 'fl_oz', dimension: 'liquid' };
    const { unmount } = render(<Parts.AmountRow row={row} rate={{ rate: '0.9', rateUnit: 'fl_oz', max: 0.5 }} onChange={() => {}} />);
    expect(screen.getByLabelText('Taurus SC rate').value).toBe('0.9');
    expect(screen.getByText('> label max 0.5')).toBeTruthy();
    unmount();
    const off = render(<ProductWarningsProvider value={false}><Parts.AmountRow row={row} rate={{ rate: '0.9', rateUnit: 'fl_oz', max: 0.5 }} onChange={() => {}} /></ProductWarningsProvider>);
    expect(screen.getByLabelText('Taurus SC rate').value).toBe('0.9');
    expect(screen.queryByText(/label max/)).toBeNull();
    off.unmount();
    render(<Parts.AmountRow row={row} rate={{ rate: '', rateUnit: '', max: null }} onChange={() => {}} />);
    expect(screen.queryByLabelText('Taurus SC rate')).toBeNull();
    expect(screen.queryByText(/label max/)).toBeNull();
  });
});

// Schedule access codes (owner ruling 2026-10-26): the stop's codes in the
// Complete service header, from the day row's gate lines.
describe('SheetHeader access codes', () => {
  afterEach(cleanup);
  const service = {
    serviceType: 'Pest Control',
   
    propertyAlerts: [
      { type: 'gate', text: 'Gate: #2424 (neighborhood, confirm on site)' },
      { type: 'gate', text: 'Lockbox: 2468' },
      { type: 'pet', text: '1 dog' },
    ],
  };
  const header = (props) => <Parts.SheetHeader titleId="t" title="Complete service" visit={{}} onClose={() => {}} {...props} />;

  it('shows the codes under the contact lines, amber while a neighborhood code is unconfirmed', () => {
    render(header({ service }));
    const block = screen.getByLabelText('Access codes');
    expect(block.className).toContain('is-unconfirmed');
    expect(block.textContent).toBe('Gate#2424confirm on siteLockbox2468');
  });

  it('shows nothing once the visit is saved or with no code', () => {
    const { rerender } = render(header({ service, done: true }));
    expect(screen.queryByLabelText('Access codes')).toBeNull();
    rerender(header({ service: { ...service, propertyAlerts: [{ type: 'pet', text: '1 dog' }] } }));
    expect(screen.queryByLabelText('Access codes')).toBeNull();
  });

  it('SavedView moves on with no product line when a product warning is all there is, and keeps it off a screen that stays', () => {
    const warning = 'Celsius WG: over the yearly limit.';
    const onCompleted = vi.fn();
    const view = render(<Parts.SavedView service={{ address: '1 Main' }} response={{ success: true, completionAdvisories: [warning] }} onCompleted={onCompleted} />);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(warning)).toBeNull();
    view.unmount();
    render(<Parts.SavedView stay service={{ address: '1 Main' }} response={{ success: true, completionAdvisories: [warning] }} />);
    expect(screen.getByRole('button', { name: 'Next stop' })).toBeTruthy();
    expect(screen.queryByText(warning)).toBeNull();
  });
});
