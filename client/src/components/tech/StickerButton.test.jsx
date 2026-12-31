// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import StickerButton from './StickerButton';

afterEach(cleanup);

it('shows the termite protection notice with only the inspection date and the address filled in', async () => {
  render(<StickerButton findings={{ property_address: '1 Example Street' }} projectDate="2026-12-24">Preview sticker</StickerButton>);
  fireEvent.click(screen.getByRole('button', { name: 'Preview sticker' }));
  const blank = async (label) => (await screen.findByText(label)).parentElement.firstChild.textContent;
  expect(await blank('Date of WDO Inspection')).toBe('12/24/2026');
  expect(await blank('Address')).toBe('1 Example Street');
  for (const label of ['Date of Initial Treatment', 'Wood Destroying Organism Treated For', 'Gallons Applied', 'Renewal Due By']) expect(await blank(label)).toBe('');
});
