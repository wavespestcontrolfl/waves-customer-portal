// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { BacklinkTrend } from './SEOPage.jsx';

afterEach(cleanup);

const snapshots = [
  { snapshot_date: '2026-12-21T00:00:00.000Z', total_backlinks: 4881 },
  { snapshot_date: '2026-12-14T00:00:00.000Z', total_backlinks: 2440 },
  { snapshot_date: '2026-12-07T00:00:00.000Z', total_backlinks: 0 },
];

it('scales to the tallest bar, oldest first, and leaves the saved array alone', () => {
  const saved = [...snapshots];
  const { rerender } = render(<BacklinkTrend snapshots={saved} />);
  rerender(<BacklinkTrend snapshots={saved} />);
  expect(screen.getAllByTestId('backlink-bar').map((bar) => bar.style.height)).toEqual(['4px', '30px', '60px']);
  expect(saved).toEqual(snapshots);
  expect(screen.getAllByText('Dec 21').length).toBeGreaterThan(0);
  expect(screen.getAllByText('4,881').length).toBeGreaterThan(0);
  expect(screen.getByText('Backlink trend')).toBeInTheDocument();
});
