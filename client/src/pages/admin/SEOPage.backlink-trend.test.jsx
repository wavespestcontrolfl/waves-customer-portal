// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import LinksOverview, { LinksTrend } from './seo/LinksOverview';

afterEach(cleanup);

const snapshots = [
  { snapshot_date: '2026-12-21T00:00:00.000Z', total_backlinks: 4881 },
  { snapshot_date: '2026-12-14T00:00:00.000Z', total_backlinks: null },
  { snapshot_date: '2026-12-07T00:00:00.000Z', total_backlinks: 2440 },
];
const points = () => screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'));

it('draws the line oldest first, opens with its point, and leaves out a day with no count', () => {
  const saved = [...snapshots];
  const { rerender } = render(<LinksTrend snapshots={saved} />);
  rerender(<LinksTrend snapshots={saved} />);
  expect(points()).toEqual(['Dec 7: 2,440 links', 'Dec 21: 4,881 links']);
  expect(screen.getByText('Links are up 100%')).toBeInTheDocument();
  expect(saved).toEqual(snapshots);
});

it('draws no line from one count', () => {
  const { container } = render(<LinksTrend snapshots={snapshots.slice(0, 2)} />);
  expect(container).toBeEmptyDOMElement();
});

it('shows three tiles, colored only above zero, and no Lost tile when the losses are not known', () => {
  const { rerender } = render(<LinksOverview data={{ total: 9, critical: 2, warning: 0, velocity: { lost_7d: 0 } }} />);
  const value = (label) => screen.getByText(label).nextSibling;
  expect(value('Critical')).toHaveTextContent('2');
  expect(value('Critical')).toHaveClass('text-alert-fg');
  expect(value('Warning')).not.toHaveClass('text-warn-fg');
  expect(value('Lost 7d')).not.toHaveClass('text-alert-fg');
  for (const gone of ['Total links', 'Clean', 'Citations', 'New 7d', 'Net 7d', 'Trend']) expect(screen.queryByText(gone)).not.toBeInTheDocument();

  rerender(<LinksOverview data={{ total: 9, critical: 2, warning: 0 }} />);
  expect(screen.queryByText('Lost 7d')).not.toBeInTheDocument();
});
