// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import LawnReportViewPage from './LawnReportViewPage';
import PhotoAssessmentSection, { PRICE_SECTION_ID } from '../components/estimate/PhotoAssessmentSection';

const CARDS = {
  headline: 'your new sod is mostly green',
  intro: 'A few tan spots are worth a closer look.',
  dated: 'Assessed Thursday, December 24, 2026',
  findings: [{ id: 'f1', title: 'Tan patches in the sunny part', see: 'Tan patches show.', could_be: 'It could be dry soil.', visit: 'We check how damp the soil is.', photos: [2], short: false, first: 'This can spread, so it comes first.', fixes: [{ when: 'If it is chinch bugs', text: 'We treat the spots where we count them.' }] },
    { id: 'f2', title: 'Torn tips', see: 'Tips are torn.', could_be: 'It could be a dull mower blade.', visit: 'We check the blades.', photos: [0], short: true, first: null, fixes: [] }],
  photo_urls: { 0: 'https://signed.example/0', 2: 'https://signed.example/2' },
  plan: { based_on: 'Based on sod laid about November 11.', steps: [{ when: 'First visit', what: 'Find the cause.' }] },
  tips: ['Ask whoever mows to keep the blade sharp.'],
};
const REPORT = { first_name: 'Dana', city: 'Venice', cards: CARDS, findings: [], summary: 'Old summary line.', seasonal_context: null, pricing: null };

async function open(report) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, report }) })));
  render(
    <MemoryRouter initialEntries={['/lawn-report/abc123']}>
      <Routes><Route path="/lawn-report/:token" element={<LawnReportViewPage />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { level: 1, name: 'Dana, your new sod is mostly green' });
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('prints what we would do for each cause, the steps, and a way to ask for the price', async () => {
  await open(REPORT);
  expect(screen.getByRole('img', { name: /Tan patches/ })).toHaveAttribute('src', 'https://signed.example/2');
  expect(screen.getByRole('heading', { name: 'If it is chinch bugs' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Smaller things' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Get my price' })).toBeInTheDocument();
  expect(screen.getByText(/We check how damp the soil is\./)).toBeInTheDocument();
  expect(screen.getByText('Your lawn, step by step')).toBeInTheDocument();
  expect(screen.queryByText('Old summary line.')).not.toBeInTheDocument();
});

it('on an estimate that already has walkthrough photos, the cards print without theirs', () => {
  const assessment = { type: 'lawn', report: REPORT };
  const { rerender } = render(<PhotoAssessmentSection assessment={assessment} />);
  expect(screen.getByRole('img', { name: /Tan patches/ })).toBeInTheDocument();
  rerender(<PhotoAssessmentSection assessment={assessment} hidePhotos />);
  expect(screen.queryAllByRole('img')).toHaveLength(0);
  expect(screen.getByText('Tan patches in the sunny part')).toBeInTheDocument();
});

it('the estimate offers a jump to its price above the cards, and only when the page has one', () => {
  const section = <PhotoAssessmentSection assessment={{ type: 'lawn', report: REPORT }} />;
  const scrollIntoView = vi.fn();
  render(<>{section}<div id={PRICE_SECTION_ID} ref={(el) => { if (el) el.scrollIntoView = scrollIntoView; }} /></>);
  screen.getByRole('button', { name: 'See price and pick a time' }).click();
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
  cleanup();
  render(section);
  expect(screen.queryByRole('button', { name: 'See price and pick a time' })).not.toBeInTheDocument();
});

it('a copy frozen before the fixes still renders', () => {
  const old = { id: 'f1', title: 'Tan patches', see: 'Tan patches show.', could_be: 'It could be dry soil.', visit: 'We check the soil.', photos: [0, 2] };
  render(<PhotoAssessmentSection assessment={{ type: 'lawn', report: { ...REPORT, cards: { ...CARDS, findings: [old], plan: undefined } } }} />);
  expect(screen.getByRole('heading', { name: 'Tan patches' })).toBeInTheDocument();
});
