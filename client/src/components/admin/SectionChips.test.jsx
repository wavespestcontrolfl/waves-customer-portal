// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SectionChips from './SectionChips';

const OPTIONS = [{ value: 'open', label: 'Open' }, { value: 'all', label: 'All' }, { value: 'lost', label: 'Lost' }];

function Row({ start = 'open', onPick }) {
  const [value, setValue] = useState(start);
  return <SectionChips label="Stage" value={value} options={OPTIONS} onChange={(next) => { onPick(next); setValue(next); }} />;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('SectionChips', () => {
  it('names the group and marks exactly one choice as selected', () => {
    const onPick = vi.fn();
    render(<Row onPick={onPick} />);
    const pressed = () => screen.getAllByRole('button').filter((chip) => chip.getAttribute('aria-pressed') === 'true').map((chip) => chip.textContent);
    expect(screen.getByRole('group', { name: 'Stage' })).toBeInTheDocument();
    expect(pressed()).toEqual(['Open']);
    fireEvent.click(screen.getByRole('button', { name: 'Lost' }));
    expect(onPick).toHaveBeenCalledWith('lost');
    expect(pressed()).toEqual(['Lost']);
  });

  it('slides sideways to a chosen one that starts off screen', () => {
    // jsdom has no layout: put every chip 500 px into a row that shows 300.
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
    render(<Row start="lost" onPick={() => {}} />);
    expect(screen.getByRole('group', { name: 'Stage' }).scrollLeft).toBe(484);
  });
});
