// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import VisitProtocol from './VisitProtocol';
import reference from '../../../../server/config/tree-shrub-field-guide.json';
import protocols from '../../../../server/config/protocols.json';

const D = { card: '#fff', heading: '#18181b', muted: '#71717a', border: '#e4e4e7', bg: '#f4f4f5', white: '#fff', red: '#c8312f' };
const procedure = { name: 'Synthetic procedure', source: 'Service template', title: 'Visit 9 · Sep', objective: 'Document conditions.', visitNotes: ['Do not enter the marked-off area.'], steps: ['Inspect the marked area.'], conditional: ['Take a detail photo if needed.'], notes: ['Reference note for this procedure.'] };
const card = { strip: { program: 'Synthetic booked service' }, planBlocks: [{ message: 'Fixture block remains unresolved.' }], protocol: { procedure, addons: [{ name: 'Unmatched add-on', procedure: null, note: 'No protocol matched this add-on' }] } };
beforeEach(() => { vi.stubGlobal('scrollTo', vi.fn()); });
// The steps, safety and amounts are in the SOP, one tap from Products (owner 2026-12-26).
const openSop = (which = 0) => { fireEvent.click(screen.getAllByRole('button', { name: 'SOP' })[which]); return within(screen.getByRole('dialog', { name: 'Service SOP' })); };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps safety rules visible on the technician field guide and notes reachable in the SOP', () => {
  const guide = { ...protocols.tree_shrub.visits[0].fieldGuide, ...reference, month: 'Jan' };
  const guided = { ...procedure, fieldGuide: guide, safetyRules: protocols.tree_shrub.safety_rules };
  render(<VisitProtocol card={{ ...card, protocol: { procedure: guided, addons: [] } }} D={D} />);
  const sop = openSop();
  for (const rule of guided.safetyRules) expect(sop.getByText(rule)).toBeVisible();
  fireEvent.click(sop.getByText('All steps'));
  expect(sop.getByText(procedure.notes[0])).toBeVisible();
});

it('reads the selected procedure in place, leaves the blocks to the top of the screen, and restores focus after Escape', () => {
  render(<VisitProtocol card={card} D={D} />);
  expect(screen.queryByText('Do not enter the marked-off area.')).not.toBeInTheDocument();
  expect(screen.getByText('No protocol matched this add-on')).toBeVisible();
  expect(screen.queryByText('Fixture block remains unresolved.')).not.toBeInTheDocument();
  const opener = screen.getByRole('button', { name: 'SOP' });
  opener.focus();
  fireEvent.click(opener);
  const sheet = screen.getByRole('dialog', { name: 'Service SOP' });
  expect(within(sheet).getByText('Reference note for this procedure.')).toBeVisible();
  expect(within(sheet).getByText('Do not enter the marked-off area.')).toBeVisible();
  expect(sheet).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(opener).toHaveFocus();
});

it('does not offer a readable SOP for a missing published procedure', () => {
  render(<VisitProtocol card={{ ...card, lineNote: 'No protocol matched this service', protocol: { procedure: null, addons: [] } }} D={D} />);
  expect(screen.getByText('No protocol matched this service')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'SOP' })).not.toBeInTheDocument();
});

it('shows a procedure Safety section in the SOP, and writes it into the text download (misting rules, no field guide)', async () => {
  const safety = protocols.mosquito_misting.safety_rules;
  const misting = { ...procedure, name: 'Mosquito Misting System Protocol', safety };
  render(<VisitProtocol card={{ ...card, protocol: { procedure: misting, addons: [] } }} D={D} />);
  fireEvent.click(screen.getByRole('button', { name: 'SOP' }));
  const sheet = screen.getByRole('dialog', { name: 'Service SOP' });
  expect(within(sheet).getByText('Safety')).toBeVisible();
  for (const rule of safety) expect(within(sheet).getByText(rule)).toBeVisible();
  let blob = null;
  vi.stubGlobal('URL', { createObjectURL: (value) => { blob = value; return 'blob:test'; }, revokeObjectURL: () => {} });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(within(sheet).getByRole('button', { name: 'Download text' }));
  const text = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(blob);
  });
  expect(text).toContain('Safety');
  for (const rule of safety) expect(text).toContain(rule);
  vi.restoreAllMocks();
});

it('shows mix amounts in the SOP when the stop screen has none', () => {
  const withMix = {
    ...procedure,
    mixRates: [
      { product: 'Atticus Antapex WSG', where: 'Inside cracks', perGallon: { amount: 10, unit: 'g' }, sprayers: ['bg_1_gal', 'flowzone_4_gal'] },
    ],
  };
  render(<VisitProtocol card={{ ...card, protocol: { procedure: withMix, addons: [] } }} D={D} />);
  openSop();
  expect(screen.getByText('Mix Amounts')).toBeVisible();
  expect(screen.getByText('Atticus Antapex WSG')).toBeVisible();
  expect(screen.getByText('10 g')).toBeVisible();
  expect(screen.getByText('40 g')).toBeVisible();
});

it('keeps mix amounts visible and shows matching spray check warnings for primary and add-on procedures', () => {
  const mosquitoProc = {
    ...procedure,
    name: 'Mosquito Control Protocol',
    mixRates: [
      { product: 'Suspend Polyzone', where: 'Shaded foliage', perGallon: { amount: 1.1, unit: 'fl oz' }, sprayers: ['flowzone_4_gal'] },
    ],
  };
  const addonProc = {
    ...procedure,
    name: 'Fire Ant Yard Add-On',
    mixRates: [
      { product: 'Topchoice Granular Insecticide', where: 'Lawn broadcast', dose: '2 lb per 1,000 sq ft' },
    ],
  };
  const withSprayWarnings = {
    ...card,
    planBlocks: [],
    products: [
      {
        id: 'p-poly',
        name: 'Suspend PolyZone',
        verdict: 'hold',
        verdictReason: 'Wind 18 mph exceeds 15 mph PolyZone limit.',
        amountNote: 'Spray hold: Wind 18 mph exceeds 15 mph PolyZone limit.',
      },
      {
        id: 'p-topchoice',
        name: 'Topchoice Granular Insecticide',
        verdict: 'ok',
      },
    ],
    protocol: {
      procedure: {
        ...mosquitoProc,
        mixRates: [
          ...mosquitoProc.mixRates,
          { product: 'Taurus SC', productId: 'p-taurus', where: 'Foundation pin', perGallon: { amount: 0.8, unit: 'fl oz' }, sprayers: ['bg_1_gal'], sprayCheck: { verdict: 'hold', reason: 'Heavy rain expected within 2 hours.' } },
          { product: 'Suspend PolyZone', productId: null, where: 'Failed server lookup check', perGallon: { amount: 0.4, unit: 'fl oz' }, sprayers: ['bg_1_gal'], calibrationWarnings: ['Assigned sprayer puts out 2 gal per 1,000 sq ft instead of 1.'] },
        ],
      },
      addons: [{
        name: 'Fire Ant Yard',
        procedure: {
          ...addonProc,
          mixRates: [{
            product: 'Topchoice Granular Insecticide',
            productId: 'p-topchoice',
            labelWarning: 'Label rate not yet verified',
            where: 'Lawn broadcast',
            dose: '2 lb per 1,000 sq ft',
          }],
        },
        note: null,
      }],
    },
  };
  render(<VisitProtocol card={withSprayWarnings} D={D} />);
  openSop();
  expect(screen.getByText('4.4 fl oz')).toBeVisible();
  expect(screen.getByText(/Wind 18 mph exceeds 15 mph PolyZone limit/)).toBeVisible();
  expect(screen.getByText(/0\.4 fl oz/)).toBeVisible();
  expect(screen.getByText(/Heavy rain expected within 2 hours/)).toBeVisible();
  expect(screen.getByText(/Product check unavailable on this Job Card/)).toBeVisible();
  expect(screen.getByText(/Assigned sprayer puts out 2 gal per 1,000 sq ft/)).toBeVisible();
  // Topchoice's dose and label warning are on its Job tab card.
  fireEvent.keyDown(document, { key: 'Escape' });
  openSop(1);
  expect(screen.queryByText('2 lb per 1,000 sq ft')).not.toBeInTheDocument();
});

it('a procedure without safety rules renders no Safety section', () => {
  render(<VisitProtocol card={card} D={D} />);
  openSop();
  expect(screen.queryByText('Safety')).not.toBeInTheDocument();
});

it('shows assigned-sprayer calibration and spray warnings on Tree & Shrub field-guide mix rows', () => {
  const guide = {
    ...protocols.tree_shrub.visits[2].fieldGuide,
    ...reference,
    month: 'Mar',
    mixRates: [{
      product: 'Acelepryn Insecticide',
      productId: 'p-ace',
      where: 'Leaf-feeding caterpillars',
      perGallon: { amount: 0.02, unit: 'fl oz', amountMax: 0.16 },
      sprayers: ['bg', 'flowzone', 'rig'],
      calibrationWarnings: ['Truck Rig #1 sprays 3 gal per 1,000 sq ft, exceeding the 0.37 fl oz per 1,000 sq ft one-spray limit.'],
    }],
  };
  const guided = { ...procedure, fieldGuide: guide, safetyRules: protocols.tree_shrub.safety_rules };
  const liveCard = {
    ...card,
    planBlocks: [],
    products: [{ id: 'p-ace', name: 'Acelepryn Insecticide', verdict: 'caution', verdictReason: 'Rain forecast within 48 hours.' }],
    protocol: { procedure: guided, addons: [] },
  };
  render(<VisitProtocol card={liveCard} D={D} />);
  openSop();
  expect(screen.getByText(/exceeding the 0\.37 fl oz per 1,000 sq ft one-spray limit/)).toBeVisible();
  expect(screen.getByText(/Rain forecast within 48 hours/)).toBeVisible();
});

const mixRow = (product, productId, extra) => ({ product, productId, where: `${product} place`, perGallon: { amount: 0.4, unit: 'fl oz' }, sprayers: ['bg_1_gal', 'flowzone_4_gal'], ...extra });

it('leaves amounts to the Job tab, and keeps the amount and warnings of a product the Job tab does not have', () => {
  const mixRates = [mixRow('Taurus SC', 'taurus'), mixRow('Unmatched mix', null, { labelWarning: 'Label rate not yet verified' })];
  render(<VisitProtocol card={{ ...card, products: [{ id: 'taurus', name: 'Taurus SC', verdict: 'ok' }], protocol: { procedure: { ...procedure, mixRates }, addons: [] } }} D={D} />);
  openSop();
  expect(screen.queryByText('Taurus SC')).not.toBeInTheDocument();
  expect(screen.getByText('Unmatched mix')).toBeVisible();
  expect(screen.getByText('1.6 fl oz')).toBeVisible();
  expect(screen.getByText(/Label rate not yet verified/)).toBeVisible();
  expect(screen.getByText('Inspect the marked area.')).toBeVisible();
  cleanup();
  render(<VisitProtocol card={{ ...card, products: [{ id: 'taurus', name: 'Taurus SC', verdict: 'ok' }], protocol: { procedure: { ...procedure, mixRates: mixRates.slice(0, 1) }, addons: [] } }} D={D} />);
  openSop();
  expect(screen.queryByText('Mix Amounts')).not.toBeInTheDocument();
});

it('lists a tree & shrub product by name and place, with its warning but not its amount, when the Job tab has it', () => {
  const guide = { ...reference, month: 'Mar', title: 'Visit', routine: [], conditional: [{ key: 'acelepryn', where: 'Leaf-feeding caterpillars' }], dont: ['Do not spray blooms.'], palmChart: [] };
  const product = reference.products.acelepryn;
  const row = mixRow(product.name, 'ace', { labelWarning: 'Label rate not yet verified', sprayers: ['bg', 'flowzone'] });
  const show = (products) => render(<VisitProtocol card={{ ...card, products, protocol: { procedure: { ...procedure, fieldGuide: { ...guide, mixRates: [row] }, safetyRules: ['Wear gloves.'] }, addons: [] } }} D={D} />) && openSop();
  show([{ id: 'ace', name: product.name, verdict: 'ok' }]);
  expect(screen.getByText('Leaf-feeding caterpillars')).toBeVisible();
  expect(screen.getByText(/Label rate not yet verified/)).toBeVisible();
  expect(within(screen.getByRole('region', { name: 'Safety' })).getByText('Do not spray blooms.')).toBeVisible();
  expect(within(screen.getByRole('dialog', { name: 'Service SOP' })).getByText('Wear gloves.')).toBeVisible();
  expect(screen.queryByText(/fl oz|tsp/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Mix size')).not.toBeInTheDocument();
  cleanup();
  show([]);
  expect(screen.getByText(/fl oz|tsp/)).toBeVisible();
});

it('keeps the mix size picker for a per-gallon product left on the tab', () => {
  const product = reference.products.dipel;
  expect(product.mix).toBeUndefined();
  const guide = { ...reference, month: 'Mar', title: 'Visit', routine: [], conditional: [{ key: 'dipel', where: 'Young caterpillars' }], dont: [], palmChart: [], mixRates: [mixRow(product.name, null, { sprayers: ['bg', 'flowzone'] })] };
  render(<VisitProtocol card={{ ...card, products: [], protocol: { procedure: { ...procedure, fieldGuide: guide }, addons: [] } }} D={D} />);
  openSop();
  expect(screen.getByText('1.6 fl oz')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Mix size'), { target: { value: 'rig' } });
  expect(screen.getByText('44 fl oz')).toBeVisible();
});

it('keeps every service\'s safety lines on the stop itself, each once', () => {
  const sign = 'Post the notice sign.';
  const flea = { ...procedure, safety: ['Cover fish tanks.', sign] };
  const lawn = { ...procedure, visitNotes: ['Spreader visit.', 'Fertilizer safety: Use the deflector shield. Keep a 10 ft band from water.'] };
  render(<VisitProtocol card={{ ...card, protocol: { procedure: flea, addons: [{ name: 'Lawn', procedure: lawn }, { name: 'Shrubs', procedure: { ...procedure, safetyRules: [sign] } }] } }} D={D} />);
  const lines = within(screen.getByRole('region', { name: 'Safety' })).getAllByRole('listitem').map((line) => line.textContent);
  expect(lines).toEqual(['Cover fish tanks.', sign, 'Use the deflector shield.', 'Keep a 10 ft band from water.']);
});

it("shows the month's own prohibitions of a tree & shrub visit without opening the SOP", () => {
  const months = protocols.tree_shrub.visits.filter((visit) => visit.fieldGuide?.dont?.length);
  expect(months.length).toBeGreaterThan(5);
  for (const { fieldGuide } of months) {
    render(<VisitProtocol card={{ ...card, products: [], protocol: { procedure: { ...procedure, fieldGuide }, addons: [] } }} D={D} />);
    const safety = screen.getByRole('region', { name: 'Safety' });
    for (const line of fieldGuide.dont) expect(within(safety).getByText(line)).toBeInTheDocument();
    cleanup();
  }
});
