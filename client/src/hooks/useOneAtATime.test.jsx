// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import useOneAtATime from './useOneAtATime';

it('a second action while the first is on its way does not run and answers false', async () => {
  const { result } = renderHook(() => useOneAtATime());
  let end;
  const first = result.current(() => new Promise((resolve) => { end = resolve; }));
  const second = vi.fn();
  expect(await result.current(second)).toBe(false);
  expect(second).not.toHaveBeenCalled();
  end('saved');
  expect(await first).toBe('saved');
  // The next one runs again.
  expect(await result.current(() => 'next')).toBe('next');
});

it('an action that fails frees the next one', async () => {
  const { result } = renderHook(() => useOneAtATime());
  await expect(result.current(() => Promise.reject(new Error('refused')))).rejects.toThrow('refused');
  expect(await result.current(() => 'next')).toBe('next');
});
