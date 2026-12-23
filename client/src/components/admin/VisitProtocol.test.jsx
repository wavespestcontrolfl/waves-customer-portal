// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import VisitProtocol, { protocolCardHref } from './VisitProtocol';
import reference from '../../../../server/config/tree-shrub-field-guide.json';
import protocols from '../../../../server/config/protocols.json';

const D = { card: '#fff', heading: '#18181b', muted: '#71717a', border: '#e4e4e7', bg: '#f4f4f5', white: '#fff', red: '#c8312f' };
const procedure = { name: 'Synthetic procedure', source: 'Service template', title: 'Visit 9 · Sep', objective: 'Document conditions.', visitNotes: ['Do not enter the marked-off area.'], steps: ['Inspect the marked area.'], conditional: ['Take a detail photo if needed.'], notes: ['Reference note for this procedure.'] };
const card = { strip: { program: 'Synthetic booked service' }, planBlocks: [{ message: 'Fixture block remains unresolved.' }], protocol: { procedure, addons: [{ name: 'Unmatched add-on', procedure: null, note: 'No protocol matched this add-on' }] } };
beforeEach(() => { vi.stubGlobal('scrollTo', vi.fn()); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps safety rules visible on the technician field guide and notes reachable in the SOP', () => {
  const guide = { ...protocols.tree_shrub.visits[0].fieldGuide, ...reference, month: 'Jan' };
  const guided = { ...procedure, fieldGuide: guide, safetyRules: protocols.tree_shrub.safety_rules };
  render(<VisitProtocol card={{ ...card, protocol: { procedure: guided, addons: [] } }} D={D} />);
  for (const rule of guided.safetyRules) expect(screen.getByText(rule)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Read SOP' }));
  expect(within(screen.getByRole('dialog')).getByText(procedure.notes[0])).toBeVisible();
});

it('reads the selected procedure in place, keeps blocks visible, and restores focus after Escape', () => {
  render(<VisitProtocol card={card} D={D} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Fixture block remains unresolved.');
  expect(screen.getByText('Do not enter the marked-off area.')).toBeVisible();
  expect(screen.getByText('No protocol matched this add-on')).toBeVisible();
  const opener = screen.getByRole('button', { name: 'Read SOP' });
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
  render(<VisitProtocol card={{ ...card, protocol: { procedure: null, addons: [] } }} D={D} />);
  expect(screen.getByText('No published procedure is available for this booked service.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Read SOP' })).not.toBeInTheDocument();
});

it('shows a procedure Safety section on the card and in the SOP, and writes it into the text download (misting rules, no field guide)', async () => {
  const safety = protocols.mosquito_misting.safety_rules;
  const misting = { ...procedure, name: 'Mosquito Misting System Protocol', safety };
  render(<VisitProtocol card={{ ...card, protocol: { procedure: misting, addons: [] } }} D={D} />);
  expect(screen.getByText('Safety')).toBeVisible();
  for (const rule of safety) expect(screen.getByText(rule)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Read SOP' }));
  const sheet = screen.getByRole('dialog', { name: 'Service SOP' });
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

it('shows mix amounts on the procedure card when provided and renders warning text', () => {
  const withMix = {
    ...procedure,
    mixRates: [
      { product: 'Atticus Antapex WSG', where: 'Inside cracks', perGallon: { amount: 10, unit: 'g' }, sprayers: ['bg_1_gal', 'flowzone_4_gal'] },
    ],
  };
  render(<VisitProtocol card={{ ...card, protocol: { procedure: withMix, addons: [] } }} D={D} />);
  expect(screen.getByText('Mix Amounts')).toBeVisible();
  expect(screen.getByText('Atticus Antapex WSG')).toBeVisible();
  expect(screen.getByText('10 g')).toBeVisible();
  expect(screen.getByText('40 g')).toBeVisible();
  expect(screen.getByText('Check these warnings before application.')).toBeVisible();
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
  expect(screen.getByText('4.4 fl oz')).toBeVisible();
  expect(screen.getByText(/Wind 18 mph exceeds 15 mph PolyZone limit/)).toBeVisible();
  expect(screen.getByText(/0\.4 fl oz/)).toBeVisible();
  expect(screen.getByText(/Heavy rain expected within 2 hours/)).toBeVisible();
  expect(screen.getByText(/Product check unavailable on this Job Card/)).toBeVisible();
  expect(screen.getByText(/Assigned sprayer puts out 2 gal per 1,000 sq ft/)).toBeVisible();
  // Topchoice's dose and label warning are on its Job tab card.
  expect(screen.queryByText('2 lb per 1,000 sq ft')).not.toBeInTheDocument();
});

it('a procedure without safety rules renders no Safety section', () => {
  render(<VisitProtocol card={card} D={D} />);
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
  expect(screen.getByText(/exceeding the 0\.37 fl oz per 1,000 sq ft one-spray limit/)).toBeVisible();
  expect(screen.getByText(/Rain forecast within 48 hours/)).toBeVisible();
});

const mixRow = (product, productId, extra) => ({ product, productId, where: `${product} place`, perGallon: { amount: 0.4, unit: 'fl oz' }, sprayers: ['bg_1_gal', 'flowzone_4_gal'], ...extra });

it('leaves amounts to the Job tab, and keeps the amount and warnings of a product the Job tab does not have', () => {
  const mixRates = [mixRow('Taurus SC', 'taurus'), mixRow('Unmatched mix', null, { labelWarning: 'Label rate not yet verified' })];
  render(<VisitProtocol card={{ ...card, products: [{ id: 'taurus', name: 'Taurus SC', verdict: 'ok' }], protocol: { procedure: { ...procedure, mixRates }, addons: [] } }} D={D} />);
  expect(screen.queryByText('Taurus SC')).not.toBeInTheDocument();
  expect(screen.getByText('Unmatched mix')).toBeVisible();
  expect(screen.getByText('1.6 fl oz')).toBeVisible();
  expect(screen.getByText(/Label rate not yet verified/)).toBeVisible();
  expect(screen.getByText('Inspect the marked area.')).toBeVisible();
  cleanup();
  render(<VisitProtocol card={{ ...card, products: [{ id: 'taurus', name: 'Taurus SC', verdict: 'ok' }], protocol: { procedure: { ...procedure, mixRates: mixRates.slice(0, 1) }, addons: [] } }} D={D} />);
  expect(screen.queryByText('Mix Amounts')).not.toBeInTheDocument();
});

it('lists a tree & shrub product by name and place, with its warning but not its amount, when the Job tab has it', () => {
  const guide = { ...reference, month: 'Mar', title: 'Visit', routine: [], conditional: [{ key: 'acelepryn', where: 'Leaf-feeding caterpillars' }], dont: ['Do not spray blooms.'], palmChart: [] };
  const product = reference.products.acelepryn;
  const row = mixRow(product.name, 'ace', { labelWarning: 'Label rate not yet verified', sprayers: ['bg', 'flowzone'] });
  const show = (products) => render(<VisitProtocol card={{ ...card, products, protocol: { procedure: { ...procedure, fieldGuide: { ...guide, mixRates: [row] }, safetyRules: ['Wear gloves.'] }, addons: [] } }} D={D} />);
  show([{ id: 'ace', name: product.name, verdict: 'ok' }]);
  expect(screen.getByText('Leaf-feeding caterpillars')).toBeVisible();
  expect(screen.getByText(/Label rate not yet verified/)).toBeVisible();
  expect(screen.getByText('Do not spray blooms.')).toBeVisible();
  expect(screen.getByText('Wear gloves.')).toBeVisible();
  expect(screen.queryByText(/fl oz|tsp/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Mix size')).not.toBeInTheDocument();
  cleanup();
  show([]);
  expect(screen.getByText(/fl oz|tsp/)).toBeVisible();
});

it('links a stop procedure directly to its Protocols glance card on Today and Schedule', () => {
  expect(protocolCardHref({ programKey: 'pest', visitNumber: 3 }, '/admin/today', '?visit=stop-42')).toBe('/admin/today/reference?visit=stop-42&program=pest&card=3');
  expect(protocolCardHref({ programKey: 'pest', visitNumber: 3 }, '/admin/today')).toBe('/admin/today/reference?program=pest&card=3');
  expect(protocolCardHref({ programKey: 'pest', visitNumber: 3 }, '/admin/dispatch', '?visit=stop-42')).toBe('/admin/dispatch?tab=protocols&program=pest&card=3');
  expect(protocolCardHref({ programKey: 'st_augustine', visitMonth: 'Apr' }, '/admin/today', '?visit=stop-9')).toBe('/admin/today/reference?visit=stop-9&program=st_augustine&month=Apr');
  expect(protocolCardHref({ programKey: 'area_addon', visitNumber: 1 }, '/admin/today')).toBeNull();

  const linkedProc = { ...procedure, programKey: 'pest', visitNumber: 3 };
  render(<VisitProtocol card={{ ...card, protocol: { procedure: linkedProc, addons: [] } }} D={D} />);
  const link = screen.getByRole('link', { name: 'Open protocol card' });
  expect(link).toHaveAttribute('href', '/admin/dispatch?tab=protocols&program=pest&card=3');
});

it('keeps the mix size picker for a per-gallon product left on the tab', () => {
  const product = reference.products.dipel;
  expect(product.mix).toBeUndefined();
  const guide = { ...reference, month: 'Mar', title: 'Visit', routine: [], conditional: [{ key: 'dipel', where: 'Young caterpillars' }], dont: [], palmChart: [], mixRates: [mixRow(product.name, null, { sprayers: ['bg', 'flowzone'] })] };
  render(<VisitProtocol card={{ ...card, products: [], protocol: { procedure: { ...procedure, fieldGuide: guide }, addons: [] } }} D={D} />);
  expect(screen.getByText('1.6 fl oz')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Mix size'), { target: { value: 'rig' } });
  expect(screen.getByText('44 fl oz')).toBeVisible();
});
