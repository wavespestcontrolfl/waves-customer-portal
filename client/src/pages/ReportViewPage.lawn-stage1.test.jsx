// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReportViewPage from './ReportViewPage';
import { appliedRepeatsResult, withoutRepeatedAppliedCard } from '../components/report/lawnV2/lawnLayoutRules';
import mixedBase from './__fixtures__/lawn-layout/mixed-base.json';

// GATE_LAWN_REPORT_STAGE1_FIXES: drops the repeated "What we applied today" card on the lawn web report.
// Owner ruling 2026-12-20: lawn web report headers keep customer email and phone (matching pest/WDO reports).

const clone = (value) => structuredClone(value);
const RESULT = 'Today we applied LESCO Dimension 0.21% 18-0-10 and Gravex 20 EW.';
const EMAIL = 'test.customer@example.com';
const PHONE = '555-0190';

// The fixture's own applied sentence starts with RESULT minus its final period and carries the targeting clause after it.
const withStage1 = (base, { layout = true, result = RESULT, flag = true } = {}) => {
  const payload = clone(base);
  if (!layout) delete payload.lawnLayout;
  if (flag) payload.lawnStage1Fixes = true;
  payload.reportV2.todaysResult = result;
  return payload;
};

function renderReport(payload) {
  window.history.pushState({}, '', '/report/tok-stage1');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => payload })));
  return render(
    <MemoryRouter initialEntries={['/report/tok-stage1']}>
      <Routes><Route path="/report/:token" element={<ReportViewPage />} /></Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  const store = {};
  vi.stubGlobal('localStorage', {
    getItem: (key) => (key in store ? store[key] : null),
    setItem: (key, value) => { store[key] = String(value); },
    removeItem: (key) => { delete store[key]; },
    clear: () => { Object.keys(store).forEach((key) => delete store[key]); },
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-09T15:10:00Z'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const waitForReport = () => screen.findByText(/This report is provided for your records/);
const heroOf = (container) => container.querySelector('.service-report-hero');
const appliedLabels = (container) => [...container.querySelectorAll('[data-gt="eyebrow"], div, h2')]
  .filter((el) => el.children.length === 0 && el.textContent.trim().toLowerCase() === 'what we applied today');

describe('the pure rules', () => {
  it('appliedRepeatsResult: the result sentence (final period aside), or that sentence plus only the known targeting / surfactant suffix', () => {
    expect(appliedRepeatsResult('Today we applied A and B, targeting chinch bugs.', 'Today we applied A and B.')).toBe(true);
    expect(appliedRepeatsResult('Today we applied A and B.', 'Today we applied A and B.')).toBe(true);
    // a curly apostrophe and a straight one read the same
    expect(appliedRepeatsResult('We’re done.', "We're done.")).toBe(true);
    // the known suffixes: targets, the surfactant clause, both
    expect(appliedRepeatsResult('Today we applied A, with a surfactant added so the treatment coats the foliage evenly.', 'Today we applied A.')).toBe(true);
    expect(appliedRepeatsResult('Today we applied A, targeting chinch bugs and grubs, with a surfactant added so the treatment coats the foliage evenly.', 'Today we applied A.')).toBe(true);
    // a prefix that is NOT the same sentence keeps the card: an extra treatment, an extra sentence, an unknown clause
    expect(appliedRepeatsResult('Today we applied weed control and insect control.', 'Today we applied weed control.')).toBe(false);
    expect(appliedRepeatsResult('Today we applied weed control, and insect control as well.', 'Today we applied weed control.')).toBe(false);
    expect(appliedRepeatsResult('We’re done. Extra.', "We're done.")).toBe(false);
    expect(appliedRepeatsResult('Today we applied A. The systemic products are absorbed by the plants and keep working after the visit.', 'Today we applied A.')).toBe(false);
    expect(appliedRepeatsResult('Today we applied A.', 'Today we applied A and B.')).toBe(false);
    expect(appliedRepeatsResult('Today we applied A and B.', null)).toBe(false);
    expect(appliedRepeatsResult(null, 'Today we applied A.')).toBe(false);
    expect(appliedRepeatsResult('Today we applied A.', '')).toBe(false);
  });

  it('withoutRepeatedAppliedCard: a snapshot text that is the result plus the known suffix goes too; one that lists more stays', () => {
    const payload = withStage1(mixedBase);
    payload.reportV2.snapshot.treatmentSummary = `${RESULT.replace(/\.$/, '')}, targeting chinch bugs.`;
    expect(withoutRepeatedAppliedCard(payload).reportV2.snapshot.treatmentSummary).toBeNull();
    const more = withStage1(mixedBase);
    more.reportV2.snapshot.treatmentSummary = `${RESULT.replace(/\.$/, '')} and insect control.`;
    expect(withoutRepeatedAppliedCard(more).reportV2.snapshot.treatmentSummary).toBe(more.reportV2.snapshot.treatmentSummary);
  });

  it('withoutRepeatedAppliedCard: no flag, no change; a pest report, no change; the same object when nothing repeats', () => {
    const noFlag = withStage1(mixedBase, { flag: false });
    expect(withoutRepeatedAppliedCard(noFlag)).toBe(noFlag);
    const pest = { ...withStage1(mixedBase), serviceLine: 'pest' };
    expect(withoutRepeatedAppliedCard(pest)).toBe(pest);
    const different = withStage1(mixedBase, { result: 'We visited today.' });
    expect(withoutRepeatedAppliedCard(different)).toBe(different);
  });

  it('withoutRepeatedAppliedCard: leaves out the lead and snapshot applied text only, the same object each call', () => {
    const payload = withStage1(mixedBase);
    const out = withoutRepeatedAppliedCard(payload);
    expect(out).not.toBe(payload);
    expect(out.reportV2.lead.applied).toBeNull();
    // the fixture's snapshot text lists one more product than the result does: it is not a repeat, so it stays
    expect(out.reportV2.snapshot.treatmentSummary).toBe(payload.reportV2.snapshot.treatmentSummary);
    expect(out.reportV2.lead.headline).toBe(payload.reportV2.lead.headline);
    expect(out.reportV2.lead.next).toBe(payload.reportV2.lead.next);
    expect(payload.reportV2.lead.applied).toMatch(/^Today we applied/); // the input is not touched
    expect(withoutRepeatedAppliedCard(payload)).toBe(out);
  });
});

describe('the lawn layout page', () => {
  it('gate off (no flag): the contact block is as today; the story order has no applied card either way', async () => {
    const { container } = renderReport(withStage1(mixedBase, { flag: false }));
    await waitForReport();
    expect(heroOf(container)).toHaveTextContent(EMAIL);
    expect(heroOf(container)).toHaveTextContent(PHONE);
    expect(appliedLabels(container)).toHaveLength(0);
  });

  it('gate on: the hero keeps customer name, email, phone, and service address (owner ruling 2026-12-20)', async () => {
    const { container } = renderReport(withStage1(mixedBase));
    await waitForReport();
    const hero = heroOf(container);
    expect(hero).toHaveTextContent('Test Customer');
    expect(hero).toHaveTextContent('456 Test Ave W, Testville, FL 34000');
    expect(hero).toHaveTextContent(EMAIL);
    expect(hero).toHaveTextContent(PHONE);
  });

  it('gate on: the applied card that repeats Today\'s result is gone; the hero says it in plain words and the Visit Summary stays', async () => {
    const { container } = renderReport(withStage1(mixedBase));
    await waitForReport();
    expect(appliedLabels(container)).toHaveLength(0);
    expect(heroOf(container)).toHaveTextContent('We applied fungus control to your lawn and fed it.');
    expect(container.querySelector('#visit-summary')).not.toBeNull();
  });

  it('a plain line opens the explained products, not the applied sentence with its product names', async () => {
    const payload = withStage1(mixedBase, { result: 'We visited today.' });
    const { container } = renderReport(payload);
    await waitForReport();
    expect(appliedLabels(container)).toHaveLength(0);
    expect(container.querySelector('#products-applied .treatment-story-intro')).toHaveTextContent('Each product we used on this visit, and where it went.');
    expect(container.textContent).not.toContain(payload.reportV2.lead.applied);
  });
});

describe('the standard page (no layout key)', () => {
  it('gate off: the applied card prints', async () => {
    const { container } = renderReport(withStage1(mixedBase, { layout: false, flag: false }));
    await waitForReport();
    expect(appliedLabels(container)).toHaveLength(1);
  });

  it('gate on: the repeated applied card is gone and the contact block keeps email and phone', async () => {
    const { container } = renderReport(withStage1(mixedBase, { layout: false }));
    await waitForReport();
    expect(appliedLabels(container)).toHaveLength(0);
    expect(heroOf(container)).toHaveTextContent('Test Customer');
    expect(heroOf(container)).toHaveTextContent(EMAIL);
    expect(heroOf(container)).toHaveTextContent(PHONE);
  });
});
