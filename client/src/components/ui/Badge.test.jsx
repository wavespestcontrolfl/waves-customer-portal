// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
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

  it('moves paired legacy inline fill and foreground to the dot color without mutating style', () => {
    const legacyStyle = Object.freeze({ backgroundColor: 'green', color: 'white', marginLeft: '8px' });
    render(
      <>
        <Badge tone="neutral" active style={legacyStyle} data-testid="stage-tag">Active</Badge>
        <Badge tone="neutral" style={{ backgroundColor: 'crimson', color: 'white' }}>Lost</Badge>
      </>,
    );
    const activeTag = screen.getByTestId('stage-tag');
    expect(activeTag).toHaveClass('text-zinc-700');
    expect(activeTag.style.backgroundColor).toBe('');
    expect(activeTag.style.color).toBe('');
    expect(activeTag).toHaveStyle({ marginLeft: '8px' });
    expect(activeTag.firstChild).toHaveClass('ui-tag-dot', 'ui-tag-dot--active');
    expect(activeTag.firstChild).toHaveAttribute('aria-hidden', 'true');
    expect(activeTag.firstChild.style.color).toBe('green');
    expect(activeTag.firstChild.style.backgroundColor).toBe('');
    expect(legacyStyle).toEqual({ backgroundColor: 'green', color: 'white', marginLeft: '8px' });

    const lostTag = screen.getByText('Lost');
    expect(lostTag).toHaveClass('text-zinc-700');
    expect(lostTag.getAttribute('style')).toBeNull();
    expect(lostTag.firstChild.style.color).toBe('crimson');
  });

  it('preserves ordinary standalone foreground and spacing styles', () => {
    render(<Badge tone="neutral" style={{ color: 'navy', marginLeft: '4px' }}>Custom</Badge>);
    const tag = screen.getByText('Custom');
    expect(tag.style.color).toBe('navy');
    expect(tag.style.marginLeft).toBe('4px');
    expect(tag.style.backgroundColor).toBe('');
    expect(tag.firstChild.style.color).toBe('');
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

it('shows no tag dot on a screen of plain words', () => {
  const css = readFileSync('src/styles/ui-workspace.css', 'utf8');
  document.head.insertAdjacentHTML('beforeend', `<style>${css}</style>`);
  render(<><div className="ui-tags-plain"><Badge>Protocols</Badge></div><Badge>Done</Badge></>);
  expect(screen.getByText('Protocols').firstChild).not.toBeVisible();
  expect(screen.getByText('Done').firstChild).toBeVisible();
});
