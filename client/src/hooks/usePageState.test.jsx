// @vitest-environment jsdom
import React, { useLayoutEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import usePageState from './usePageState';

afterEach(cleanup);

let shown;
let setShown;
// `early` sets the state before the page's effects run, as a tap right after the first paint can.
function Frame({ pathname, early }) {
  const [value, setValue] = usePageState('closed', pathname);
  useLayoutEffect(() => { if (early) setValue('open'); }, [early, setValue]);
  shown = value;
  setShown = setValue;
  return null;
}

it('keeps what was opened before the first effects ran', () => {
  render(<Frame pathname="/admin/today" early />);
  expect(shown).toBe('open');
});

it('closes on a page move, and stays closed on the way back', () => {
  const { rerender } = render(<Frame pathname="/admin/today" />);
  act(() => setShown('open'));
  expect(shown).toBe('open');
  rerender(<Frame pathname="/admin/schedule" />);
  expect(shown).toBe('closed');
  rerender(<Frame pathname="/admin/today" />);
  expect(shown).toBe('closed');
});
