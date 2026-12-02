// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import AppliedProductsCard, { PRODUCTS_SAFETY_URL, safeExternalHttpsUrl } from './AppliedProductsCard';

afterEach(() => cleanup());

const baseProps = {
  card: {},
  subtle: '#FAF8F3',
  sectionTitle: {},
  secondaryButton: {},
};

describe('AppliedProductsCard', () => {
  it('enforces https:// on external product links', () => {
    expect(safeExternalHttpsUrl('https://example.com/label.pdf')).toBe('https://example.com/label.pdf');
    expect(safeExternalHttpsUrl('http://example.com/label.pdf')).toBeNull();
    expect(safeExternalHttpsUrl('javascript:alert(1)')).toBeNull();
  });

  it('renders identical neutral empty state and website link when no products are shown', () => {
    render(<AppliedProductsCard {...baseProps} items={[]} />);
    expect(screen.getByText('Applied product labels will appear here after your completed visits.')).toBeInTheDocument();
    const guideLink = screen.getByRole('link', { name: /View Waves Products & Safety Guide/i });
    expect(guideLink).toHaveAttribute('href', PRODUCTS_SAFETY_URL);
    expect(guideLink).toHaveAttribute('target', '_blank');
    expect(guideLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('renders applied products, strips unsafe URLs, and falls back cleanly when no PDFs exist', () => {
    render(
      <AppliedProductsCard
        {...baseProps}
        items={[
          {
            key: 'id:1',
            name: 'Taurus SC',
            epaReg: '53883-279',
            activeIngredient: 'Fipronil',
            signalWord: 'Caution',
            lastAppliedDate: '2026-11-28',
            labelUrl: 'https://example.com/taurus-label.pdf',
            sdsUrl: 'javascript:alert(1)',
          },
          {
            key: 'id:2',
            name: 'Advion Ant Gel',
            epaReg: '100-1498',
            activeIngredient: 'Indoxacarb',
            labelUrl: 'http://insecure.example.com/label.pdf',
            sdsUrl: null,
          },
        ]}
      />,
    );

    expect(screen.getByText('Taurus SC')).toBeInTheDocument();
    expect(screen.getByText(/Last applied: Nov 28, 2026/)).toBeInTheDocument();
    const labelLinks = screen.getAllByRole('link', { name: /EPA Label/i });
    expect(labelLinks).toHaveLength(1);
    expect(labelLinks[0]).toHaveAttribute('href', 'https://example.com/taurus-label.pdf');
    expect(labelLinks[0]).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByRole('link', { name: /SDS Sheet/i })).not.toBeInTheDocument();
    expect(screen.getByText('On file with Waves Pest Control')).toBeInTheDocument();
  });

  it('uses auto flex-basis in compact column layout so product rows do not gain 220px vertical gaps', () => {
    render(
      <AppliedProductsCard
        {...baseProps}
        compact
        items={[{ key: 'id:1', name: 'Taurus SC', epaReg: '53883-279', labelUrl: 'https://example.com/label.pdf' }]}
      />,
    );
    const title = screen.getByText('Taurus SC');
    expect(title.parentElement).toHaveStyle({ flex: '1 1 auto' });
  });
});
