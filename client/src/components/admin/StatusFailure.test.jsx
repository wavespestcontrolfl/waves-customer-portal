// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import StatusFailure from './StatusFailure';

afterEach(cleanup);

it.each(['HTTP 502', 'Failed to fetch', 'Load failed', 'Unavailable'])('leaves out a reason that says nothing: %s', (reason) => {
  render(<StatusFailure response={`Status unavailable: ${reason}`} />);
  expect(screen.getByRole('alert')).toHaveTextContent(/^Couldn't check the latest status\.$/);
});

it('keeps a reason the bar gave, and stays quiet for any other reply', () => {
  const { rerender } = render(<StatusFailure response="Status unavailable: This task is already running" />);
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check the latest status. This task is already running");
  rerender(<StatusFailure response="Two." />);
  expect(screen.queryByRole('alert')).toBeNull();
});
