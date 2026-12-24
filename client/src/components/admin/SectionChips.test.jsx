// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SectionChips from './SectionChips';

const OPTIONS = [{ value: 'open', label: 'Open' }, { value: 'all', label: 'All' }, { value: 'lost', label: 'Lost' }];

function Row({ onPick }) {
  const [value, setValue] = useState('open');
  return <SectionChips label="Stage" value={value} options={OPTIONS} onChange={(next) => { onPick(next); setValue(next); }} />;
}

afterEach(cleanup);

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
});
