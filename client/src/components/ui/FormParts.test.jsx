// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdvancedFields, SwitchRow } from './FormParts';

afterEach(cleanup);

it('a switch row is a named switch that sends the new value, and keeps its boxes under it', () => {
  const onChange = vi.fn();
  render(<SwitchRow label="Tax-exempt" checked onChange={onChange}><input aria-label="Certificate" /></SwitchRow>);
  const row = screen.getByRole('switch', { name: 'Tax-exempt' });
  expect(row).toBeChecked();
  expect(screen.getByLabelText('Certificate')).toBeVisible();
  fireEvent.click(row);
  expect(onChange).toHaveBeenCalledWith(false);
  fireEvent.click(screen.getByText('Tax-exempt'));
  expect(onChange).toHaveBeenCalledTimes(2);
});

it('Advanced starts closed, and open when the record has a limit in it', () => {
  const { rerender } = render(<AdvancedFields><p>Key</p></AdvancedFields>);
  expect(screen.getByText('Key').closest('details')).not.toHaveAttribute('open');
  rerender(<AdvancedFields key="limit" startOpen><p>Key</p></AdvancedFields>);
  expect(screen.getByText('Key').closest('details')).toHaveAttribute('open');
});
