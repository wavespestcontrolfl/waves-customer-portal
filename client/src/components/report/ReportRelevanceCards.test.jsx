// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import ReportRelevanceSection from './ReportRelevanceCards';

describe('ReportRelevanceSection', () => {
  const sample = {
    v: 1,
    continuity: {
      title: 'Since Your Last Visit (Sep 18)',
      priorDateLabel: 'Sep 18',
      lines: [
        'Last visit (Sep 18), we treated ants around the lanai and patio.',
        'Today we rechecked those areas with no active pest activity noted.',
      ],
      footnote: 'Shown from your prior visit record.',
    },
    seasonal: {
      title: 'This Season in Southwest Florida',
      monthLabel: 'December',
      body: 'Cooler, drier Southwest Florida fronts push ants and spiders toward warm foundations.',
    },
  };

  test('renders both continuity and seasonal cards on live web reports', () => {
    render(<ReportRelevanceSection relevance={sample} mode="live" />);
    expect(screen.getByTestId('visit-continuity-card')).toBeTruthy();
    expect(screen.getByTestId('seasonal-context-card')).toBeTruthy();
    expect(screen.getByText('Since Your Last Visit (Sep 18)')).toBeTruthy();
    expect(screen.getByText('This Season in Southwest Florida (December)')).toBeTruthy();
    expect(screen.getByText(/we treated ants around the lanai/i)).toBeTruthy();
    expect(screen.getByText(/Shown from your prior visit record/i)).toBeTruthy();
  });

  test('renders nothing in pdf or static modes so emailed PDFs stay untouched', () => {
    const { container: pdfContainer } = render(<ReportRelevanceSection relevance={sample} mode="pdf" />);
    expect(pdfContainer.innerHTML).toBe('');

    const { container: staticContainer } = render(<ReportRelevanceSection relevance={sample} mode="static" />);
    expect(staticContainer.innerHTML).toBe('');
  });

  test('renders nothing when relevance payload is absent or empty', () => {
    const { container } = render(<ReportRelevanceSection relevance={null} mode="live" />);
    expect(container.innerHTML).toBe('');
  });
});
