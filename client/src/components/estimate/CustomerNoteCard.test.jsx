// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import CustomerNoteCard from './CustomerNoteCard';

afterEach(cleanup);
it('shows the note to the customer, and nothing without one', () => {
  const { container, rerender } = render(<CustomerNoteCard note="Please unlock the side gate." />);
  expect(screen.getByText('Please unlock the side gate.')).toBeInTheDocument();
  rerender(<CustomerNoteCard note="  " />);
  expect(container).toBeEmptyDOMElement();
});
