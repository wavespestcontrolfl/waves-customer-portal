// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import TerminalStateCard from './TerminalStateCard';

afterEach(cleanup);

it('a declined estimate says it was declined, and how to get a new one', () => {
  render(<TerminalStateCard state="declined" address="1200 Sample Lane, Venice, FL" />);
  expect(screen.getByText(/This estimate was declined\. Changed your mind\?/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Call/ })).toHaveAttribute('href', 'tel:+19412975749');
});
