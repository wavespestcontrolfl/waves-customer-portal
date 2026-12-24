// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import LawnReportViewPage from './LawnReportViewPage';

const CARDS = {
  headline: 'your new sod is mostly green',
  intro: 'A few tan spots are worth a closer look.',
  dated: 'Assessed Thursday, December 24, 2026',
  findings: [{ id: 'f1', title: 'Tan patches in the sunny part', see: 'Tan patches show.', could_be: 'It could be dry soil.', visit: 'We check how damp the soil is.', photos: [2, 0] }],
  photo_urls: { 0: 'https://signed.example/0', 2: 'https://signed.example/2' },
  sod: { based_on: 'Based on sod laid about November 11.', steps: [{ when: 'Now', what: 'First visit', note: 'We check the roots.' }] },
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

it('prints the cards with the finding’s own photos, lead photo first', async () => {
  await open(REPORT);
  expect(screen.getAllByRole('img', { name: /Tan patches/ }).map((img) => img.getAttribute('src'))).toEqual(['https://signed.example/2', 'https://signed.example/0']);
  expect(screen.getByText('We check how damp the soil is.')).toBeInTheDocument();
  expect(screen.getByText('What happens when, on new sod')).toBeInTheDocument();
  expect(screen.queryByText('Old summary line.')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Get my free lawn plan' })).toBeInTheDocument();
});
