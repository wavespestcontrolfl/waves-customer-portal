// @vitest-environment jsdom
// Service report cleanup, client side: rate basis, the technician paragraph that adds
// nothing, photo cards that fit the photo, the trouble-spot line and one pest summary sentence.
// The document always prints them. Synthetic data only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import ServiceReportDocument from './ServiceReportDocument';
import { formatApplicationRate, formatApplicationTotal, rateWithBasis, techTextBeyondSummary, isTroubleSpotPhoto, sameSentence } from './serviceReportCleanup';

afterEach(() => cleanup());

const SUMMARY = 'Today we applied a feeding with a weed barrier, which fits the fall season. Results build gradually.';
const app = (over = {}) => ({
  id: 'app-1',
  product: { name: 'Test Granular Feed 18-0-10', epa_reg: '1-2', active_ingredient: 'Test AI' },
  methodLabel: 'Granular broadcast',
  zone_ids: [],
  rate: '4.040',
  rateUnit: 'lb',
  areaValue: '4500',
  areaUnit: 'sqft',
  totalAmount: '18.180',
  amountUnit: 'lb',
  ...over,
});
const data = (over = {}) => ({
  serviceRecordId: '00000000-0000-4000-8000-000000000003',
  serviceDate: '2026-10-20T00:00:00.000Z',
  serviceDisplayName: 'Lawn Care Service',
  serviceLine: 'lawn',
  technicianName: 'Test T.',
  customerName: 'Test Customer',
  serviceAddress: '1 Test Way, Testville, FL 00000',
  applicationMade: true,
  typedReport: { todaysResult: { headline: SUMMARY, body: '' }, findings: [], nextStepChips: [] },
  applications: [app()],
  zones: [],
  photos: [],
  reportV2: { snapshot: { overallScore: 86, statusHeadline: 'Looking great' }, lead: {} },
  ...over,
});
const text = (d, token = 'tok-c') => render(<ServiceReportDocument data={d} token={token} />).container.textContent;

describe('rate basis (item 5)', () => {
  it('prints the basis a stored rate is per', () => {
    expect(text(data())).toContain('4.04 lb per 1,000 sq ft');
  });

  it('reads the basis out of a per-area or per-gallon unit, and prints the old rate when it does not know one', () => {
    expect(rateWithBasis({ rateUnit: 'oz/1000sf' }, '0.2')).toBe('0.2 oz per 1,000 sq ft');
    expect(rateWithBasis({ rateUnit: 'fl_oz/gal' }, '1')).toBe('1 fl oz per gal');
    expect(rateWithBasis({ rateUnit: 'lb/acre' }, '2')).toBe('2 lb per acre');
    expect(rateWithBasis({ rateUnit: 'gal', areaUnit: 'sqft' }, '1')).toBe('1 gal per 1,000 sq ft');
    expect(rateWithBasis({ rateUnit: 'ml/inch dbh' }, '3')).toBe('3 ml per inch of trunk width');
    expect(rateWithBasis({ rateUnit: 'each/15ft' }, '1')).toBe('1 each per 15 ft');
    // bare unit with no square-foot area, a count unit, an unknown basis: no guess
    expect(rateWithBasis({ rateUnit: 'oz' }, '1')).toBeNull();
    expect(rateWithBasis({ rateUnit: 'oz', areaUnit: 'linear_ft' }, '1')).toBeNull();
    expect(rateWithBasis({ rateUnit: 'each', areaUnit: 'sqft' }, '1')).toBeNull();
    expect(rateWithBasis({ rateUnit: 'oz/zzz' }, '1')).toBeNull();
    expect(rateWithBasis({ rateUnit: '' }, '1')).toBeNull();
  });

  it('keeps the plain rate for a row with no known basis', () => {
    const t = text(data({ applications: [app({ areaUnit: null, areaValue: null })] }));
    expect(t).toContain('4.04 lb');
    expect(t).not.toContain('per 1,000 sq ft');
  });

  it('formats shared web/PDF rate and total strings without raw fl_oz underscores', () => {
    expect(formatApplicationRate({ rate: '0.625', rateUnit: 'fl_oz/gal' })).toBe('0.625 fl oz per gal');
    expect(formatApplicationRate({ rate: '4.500', rateUnit: 'lb', areaUnit: 'sqft' })).toBe('4.5 lb per 1,000 sq ft');
    expect(formatApplicationRate({ rate: '2.0', rateUnit: 'lb/palm' })).toBe('2 lb per palm');
    expect(formatApplicationRate({ rate: '1', rateUnit: 'fl_oz' })).toBe('1 fl oz');
    expect(formatApplicationTotal({ totalAmount: '2.500', amountUnit: 'fl_oz' })).toBe('2.5 fl oz');
    expect(formatApplicationTotal({ totalAmount: null, amountUnit: 'fl_oz' })).toBeNull();
  });
});

describe('From your technician (item 6)', () => {
  const tech = 'Today we applied a feeding with a weed barrier.';
  const withTech = (extra) => data({
    ...extra,
    reportV2: { snapshot: { overallScore: 86, statusHeadline: 'Looking great' }, lead: { techParagraph: tech } },
  });

  it('is hidden when the summary already says it', () => {
    expect(text(withTech({}))).not.toContain('From your technician');
  });

  it('prints the whole paragraph word for word when any sentence is new', () => {
    const full = `${tech} The back fence line was thin.`;
    const d = data({
      reportV2: { snapshot: { overallScore: 86, statusHeadline: 'Looking great' }, lead: { techParagraph: full } },
    });
    render(<ServiceReportDocument data={d} token="tok-d" />);
    expect(screen.getByText(full)).toBeInTheDocument();
    expect(document.body.textContent).toContain('From your technician');
  });

  it('compares without case, quote style, punctuation or spacing', () => {
    expect(techTextBeyondSummary('TODAY we  applied a feeding — with a weed barrier!', [SUMMARY])).toBe('');
    expect(techTextBeyondSummary('It’s new here.', ['Its new here'])).toBe('');
    expect(techTextBeyondSummary('Something else entirely.', [SUMMARY])).toBe('Something else entirely.');
    expect(techTextBeyondSummary('Today we applied a feeding with a weed barrier.   Something new.', [SUMMARY])).toBe('Today we applied a feeding with a weed barrier.   Something new.');
    expect(techTextBeyondSummary('', [SUMMARY])).toBe('');
  });
});

describe('photo cards and the trouble-spot line (items 10 and 4)', () => {
  const photos = [
    { id: 'p1', url: 'https://cdn.example.com/wide.jpg', caption: 'Front yard' },
    { id: 'p2', url: 'https://cdn.example.com/spot.jpg', caption: 'Trouble spot' },
  ];
  const NOTE = 'This is a thin patch we will recheck at your next visit.';

  it('sizes the photo to its own shape, capped at 190px tall', () => {
    render(<ServiceReportDocument data={data({ photos })} token="tok-e" />);
    const img = document.querySelector('img[src="https://cdn.example.com/wide.jpg"]');
    expect(img.style.height).toBe('auto');
    expect(img.style.maxHeight).toBe('190px');
    expect(img.style.width).toBe('100%');
  });

  it('lets each card size to its own photo (grid aligns to the start)', () => {
    render(<ServiceReportDocument data={data({ photos })} token="tok-e2" />);
    expect(document.querySelector('.doc-photo-grid').style.alignItems).toBe('start');
  });

  it('prints the server line once under the photos when a Trouble spot photo exists', () => {
    render(<ServiceReportDocument data={data({ photos, troubleSpotNote: NOTE })} token="tok-g" />);
    expect(screen.getAllByTestId('doc-trouble-spot-note')).toHaveLength(1);
    expect(screen.getByTestId('doc-trouble-spot-note').textContent).toBe(`Trouble spot: ${NOTE}`);
  });

  it('prints no line when the note is empty or there is no Trouble spot photo', () => {
    expect(text(data({ photos, troubleSpotNote: null }), 'tok-i')).not.toContain('Trouble spot:');
    cleanup();
    expect(text(data({ photos: [photos[0]], troubleSpotNote: NOTE }), 'tok-j')).not.toContain(NOTE);
    expect(isTroubleSpotPhoto({ caption: 'Trouble spot (front)' })).toBe(true);
    expect(isTroubleSpotPhoto({ caption: 'Front yard' })).toBe(false);
  });
});

describe('one pest summary sentence, never the stock status line', () => {
  const SENTENCE = 'We treated your property today and are watching activity levels between visits \u2014 the breakdown below shows what we\u2019re tracking.';
  const pest = (over = {}) => data({
    serviceLine: 'pest',
    typedReport: { todaysResult: { headline: 'Done', body: '' }, findings: [], nextStepChips: [] },
    reportV2: null,
    applications: [],
    pestReportV2: {
      status: { key: 'protected', label: 'Protected' },
      statusSummary: SENTENCE,
      defense: { summary: SENTENCE, items: [{ key: 'a', label: 'Perimeter shield', status: 'active', detail: 'Exterior protection was applied today.' }] },
      bugFiles: [],
    },
    ...over,
  });
  const count = (d, token) => text(d, token).split('watching activity levels between visits').length - 1;

  it('prints neither the status word nor its stock sentence (owner 2026-12-24)', () => {
    expect(count(pest(), 'tok-k')).toBe(0);
    expect(text(pest(), 'tok-l')).not.toContain('Protection status');
  });

  it('keeps the defense summary when it says something the status line does not', () => {
    const other = pest();
    other.pestReportV2.defense.summary = 'Your perimeter is protected and we are watching the entry.';
    expect(text(other, 'tok-m')).toContain('we are watching the entry');
  });

  it('compares sentences without case, quote style or punctuation', () => {
    expect(sameSentence('We\u2019re tracking it.', 'we\'re  tracking it')).toBe(true);
    expect(sameSentence('One thing', 'Another thing')).toBe(false);
    expect(sameSentence('', '')).toBe(false);
    expect(sameSentence('Text', undefined)).toBe(false);
  });
});
