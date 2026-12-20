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
});
