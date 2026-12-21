// @vitest-environment jsdom
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Table } from './Table';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('ui/Table', () => {
  // Safari reports "ResizeObserver loop completed" when a watched list changes its size twice in one frame.
  it('watches its size only when it can scroll sideways', () => {
    const observe = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe(node) { observe(node); } disconnect() {} });
    const { unmount } = render(<Table overflow="visible"><tbody /></Table>);
    expect(observe).not.toHaveBeenCalled();
    unmount();
    render(<Table><tbody /></Table>);
    expect(observe).toHaveBeenCalledTimes(2);
  });

  // A hidden (sr-only) label is placed absolutely. In a box that is not positioned it escaped the sideways scroll
  // and made the Payroll tab 99 px wider than a 390 px phone.
  it('positions the box only when it scrolls sideways, so a hidden label scrolls with the table', () => {
    const scrolling = render(<Table aria-label="Scrolling"><tbody /></Table>).getByRole('table', { name: 'Scrolling' }).parentElement;
    expect(Array.from(scrolling.classList)).toEqual(expect.arrayContaining(['relative', 'overflow-x-auto']));
    const visible = render(<Table aria-label="Visible" overflow="visible"><tbody /></Table>).getByRole('table', { name: 'Visible' }).parentElement;
    expect(visible.classList.contains('overflow-visible')).toBe(true);
    expect(visible.classList.contains('relative')).toBe(false);
  });
});
