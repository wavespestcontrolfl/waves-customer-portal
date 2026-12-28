// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import ProductDocumentLink from './ProductDocumentLink';
import { openProductDocument } from '../lib/pdfDocument';

vi.mock('../lib/pdfDocument', () => ({ openProductDocument: vi.fn(() => Promise.reject(new Error('refused'))) }));

afterEach(cleanup);
const url = 'https://maker.example/sds.pdf';

test('a product with a file opens it over the screen, and closing goes back to the link', async () => {
  render(<ProductDocumentLink product={{ id: 'p1', name: 'Fixture' }} type="sds" url={url}>SDS</ProductDocumentLink>);
  expect(openProductDocument).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'SDS' }));
  expect(screen.getByRole('dialog', { name: 'Fixture: safety sheet' })).toBeVisible();
  expect(openProductDocument).toHaveBeenCalledWith('p1', 'sds', url, expect.anything());
  // Its maker did not hand it over: it can still be opened there.
  expect(await screen.findByRole('alert')).toHaveTextContent('This document did not load here.');
  expect(screen.getByRole('link', { name: 'Open on its own site' })).toHaveAttribute('href', url);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('button', { name: 'SDS' })).toHaveFocus();
});

test.each([['a product the catalog does not hold', { product: {}, type: 'label' }], ['no file of its own', { product: { id: 'p1', name: 'Fixture' }, type: null }]])('%s is a link to the site', (_name, props) => {
  render(<ProductDocumentLink {...props} url={url}>Label</ProductDocumentLink>);
  expect(screen.getByRole('link', { name: 'Label' })).toHaveAttribute('href', url);
});
