// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import TreeShrubReportV2Section from './TreeShrubReportV2Section';

afterEach(cleanup);

// Owner 2026-12-22: the tree & shrub report carries no score, bar or trend. The
// payload below is an old one that still has all of them. Synthetic data only.
const points = [{ label: 'Aug', value: 61 }, { label: 'Oct', value: 73 }];
const oldPayload = {
  snapshot: {
    overallScore: 73, status: 'healthy', scoreExplanation: 'The score is mainly pulled down by water stress.',
    statusHeadline: 'Light insect feeding on some leaves', peaceOfMind: 'No urgent plant decline was seen today.', watching: ['Light insect feeding on some leaves'],
  },
  insights: [{ category: 'pest_pressure', status: 'watch', headline: 'Light insect feeding on some leaves', whatWeSaw: 'A few leaves are marked.' }],
  diagnosis: [{ key: 'pest_activity', label: 'Pest Activity Signals', score: 58, status: 'watch', explanation: 'Some signals.' }],
  trends: { overall: points, foliage: points, color: points, pest: points, water: points },
};

describe('TreeShrubReportV2Section without scores', () => {
  it('leads with the finding and prints no number, bar, ring or chart from an old payload', () => {
    const { container } = render(<TreeShrubReportV2Section data={oldPayload} />);
    expect(screen.getByText('What we found today')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Light insect feeding on some leaves' })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/73|61|58|score|Plant Health|Trend|Pest Activity Signals/i);
    expect(container.querySelector('svg')).toBeNull();
    // The finding keeps its status word.
    expect(screen.getByText('Watch')).toBeInTheDocument();
  });

  it('prints a plain title, once, when no finding leads', () => {
    render(<TreeShrubReportV2Section data={{ snapshot: { statusHeadline: null, peaceOfMind: 'We checked your plants on this visit.' } }} />);
    expect(screen.getAllByText('What we found today')).toHaveLength(1);
    expect(screen.getByText('We checked your plants on this visit.')).toBeInTheDocument();
  });

  it('prints every finding, not only the first three', () => {
    const insights = ['Leaf-spot signals', 'Light insect feeding', 'Water stress', 'Some thin or off-color foliage', 'What you flagged']
      .map((headline, i) => ({ headline, priority: i + 1, status: 'watch', whatWeSaw: `Seen ${i + 1}.` }));
    render(<TreeShrubReportV2Section data={{ snapshot: {}, insights }} />);
    insights.forEach(({ whatWeSaw }) => expect(screen.getByText(whatWeSaw)).toBeInTheDocument());
  });
});
