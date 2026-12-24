// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import StickerButton from './StickerButton';

afterEach(cleanup);

it('shows the WDO notice with the name typed beside the signature, and never says treated', async () => {
  let name = 'First Inspector';
  render(
    <StickerButton
      findings={{ property_address: '1 Example Street', notice_location: 'Electrical Panel' }}
      projectDate="2026-12-24"
      readInspector={() => name}
    >Preview sticker</StickerButton>,
  );
  name = 'Second Inspector';
  fireEvent.click(screen.getByRole('button', { name: 'Preview sticker' }));
  const notice = (await screen.findByTestId('wdo-inspection-notice')).textContent;
  for (const text of ['12/24/2026', 'Second Inspector', '1 Example Street', 'Electrical Panel', 'not a record of treatment']) expect(notice).toContain(text);
  expect(notice).not.toMatch(/has been treated/i);
});
