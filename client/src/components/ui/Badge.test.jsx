// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Badge } from './Badge';
import { Button } from './Button';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Badge tones', () => {
  it('renders a tag as a dot and a word, with no fill', () => {
    render(<Badge tone="alert">Overdue</Badge>);
    const tag = screen.getByText('Overdue');
    expect(tag).toHaveClass('text-alert-fg');
    expect(tag.className).not.toMatch(/\bbg-/);
    expect(tag.firstChild).toHaveClass('ui-tag-dot');
    expect(tag.firstChild).not.toHaveClass('ui-tag-dot--active');
  });

  it('runs the ring only on an active tag', () => {
    render(
      <>
        <Badge tone="accent" active>En route</Badge>
        <Badge tone="neutral">Booked</Badge>
      </>,
    );
    expect(screen.getByText('En route').firstChild).toHaveClass('ui-tag-dot--active');
    expect(screen.getByText('Booked').firstChild).not.toHaveClass('ui-tag-dot--active');
  });

  it('renders the warn tone distinctly from alert and neutral', () => {
    render(
      <>
        <Badge tone="warn" dot>Degraded</Badge>
        <Badge tone="alert">Expired</Badge>
        <Badge tone="neutral">Unknown</Badge>
      </>,
    );
    const degraded = screen.getByText('Degraded');
    expect(degraded).toHaveClass('text-warn-fg');
    // The point of the tone: a warning must not read as an alert, and must not
    // collapse into the neutral tag a missing tone would have produced.
    expect(degraded).not.toHaveClass('text-alert-fg', 'text-zinc-700');
    // The old `dot` prop must not add a second dot.
    expect(degraded.querySelectorAll('.ui-tag-dot')).toHaveLength(1);
  });

  it('falls back to neutral for an unknown tone and warns in dev (F0227)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Badge tone="nope" dot>Chip</Badge>);
    expect(screen.getByText('Chip')).toHaveClass('text-zinc-700');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('unknown tone "nope"');
  });

  it('does not warn for a known tone', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Badge tone="strong">Paid</Badge>);
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats warn as a known tone', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Badge tone="warn">Low sample</Badge>);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('Button variants', () => {
  it('falls back to primary / md for unknown variant and size', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Button variant="loud" size="xl">Go</Button>);
    const button = screen.getByRole('button', { name: 'Go' });
    expect(button).toHaveClass('bg-zinc-900', 'px-4', 'text-12');
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
