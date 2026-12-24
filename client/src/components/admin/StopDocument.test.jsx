// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import StopDocuments from './StopDocument';
import { drawPage, findInDocument, marksOnPage, openProductDocument } from '../../lib/pdfDocument';

vi.mock('../../lib/pdfDocument', () => ({ openProductDocument: vi.fn(), findInDocument: vi.fn(), marksOnPage: vi.fn(), drawPage: vi.fn() }));

const D = { action: {} };
const product = { id: 'p1', name: 'Acelepryn Insecticide', labelUrl: 'https://maker.example/label.pdf', sdsUrl: 'https://maker.example/sds.pdf' };
const show = (over = {}) => render(<StopDocuments product={{ ...product, ...over }} D={D} />);
const openLabel = () => fireEvent.click(screen.getByRole('button', { name: 'Label' }));
let destroy;

beforeEach(() => {
  destroy = vi.fn();
  openProductDocument.mockResolvedValue({ numPages: 33, loadingTask: { destroy } });
  drawPage.mockResolvedValue({ promise: Promise.resolve(), cancel: vi.fn() });
  marksOnPage.mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('a label opens over the stop at its one page on file, and closing it lets the file go', async () => {
  show({ labelSections: [{ title: 'Lawn grubs', page: 21 }] });
  expect(openProductDocument).not.toHaveBeenCalled();
  openLabel();
  expect(await screen.findByText('Page 21 of 33')).toBeInTheDocument();
  expect(openProductDocument).toHaveBeenCalledWith('p1', 'label', expect.anything());
  await waitFor(() => expect(drawPage).toHaveBeenLastCalledWith(expect.anything(), 21, expect.anything(), expect.anything()));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(screen.getByText('Page 22 of 33')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(destroy).toHaveBeenCalled();
});

test('with several pages on file it starts at the first page and offers each; a safety sheet offers none', async () => {
  show({ labelSections: [{ title: 'Indoor uses', page: 7 }, { title: 'Outdoor uses', page: 10 }] });
  openLabel();
  expect(await screen.findByText('Page 1 of 33')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Outdoor uses, page 10' }));
  expect(screen.getByText('Page 10 of 33')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByRole('button', { name: 'Safety sheet' }));
  expect(await screen.findByText('Page 1 of 33')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /page 10/ })).not.toBeInTheDocument();
});

const find = (words) => {
  fireEvent.change(screen.getByLabelText('Search this document'), { target: { value: words } });
  fireEvent.click(screen.getByRole('button', { name: 'Find' }));
};

test('a search goes to the first page with the words, marks them, and steps through the rest', async () => {
  findInDocument.mockResolvedValue({ pages: [14, 21], hasText: true });
  marksOnPage.mockImplementation(async (_pdf, _page, words) => (words ? [{ left: '1%', top: '1%', width: '1%', height: '1%' }] : []));
  show();
  openLabel();
  await screen.findByText('Page 1 of 33');
  find(' grub ');
  expect(await screen.findByText('"grub" is on 2 pages. This is 1 of 2.')).toBeInTheDocument();
  expect(screen.getByText('Page 14 of 33')).toBeInTheDocument();
  expect(await screen.findByTestId('found-words')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
  expect(screen.getByText('Page 21 of 33')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
  expect(screen.getByText('Page 14 of 33')).toBeInTheDocument();
});

test('not found, a scanned picture and a search that broke each say so', async () => {
  show();
  openLabel();
  await screen.findByText('Page 1 of 33');
  findInDocument.mockResolvedValueOnce({ pages: [], hasText: true });
  find('palm');
  expect(await screen.findByText('"palm" was not found in this document.')).toBeInTheDocument();
  findInDocument.mockResolvedValueOnce({ pages: [], hasText: false });
  find('palm');
  expect(await screen.findByText(/This document is a picture/)).toBeInTheDocument();
  findInDocument.mockRejectedValueOnce(new Error('x'));
  find('palm');
  expect(await screen.findByText('The search did not finish. Try again.')).toBeInTheDocument();
});

test('a page still shows when its words cannot be marked', async () => {
  marksOnPage.mockRejectedValue(new Error('x'));
  show();
  openLabel();
  await waitFor(() => expect(drawPage).toHaveBeenCalled());
  await screen.findByText('Page 1 of 33');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('a document its maker does not hand over says so, links to its own site, and can be tried again', async () => {
  openProductDocument.mockRejectedValueOnce(new Error('HTTP 502'));
  show({ sdsUrl: null });
  expect(screen.queryByRole('button', { name: 'Safety sheet' })).not.toBeInTheDocument();
  openLabel();
  expect(await screen.findByRole('alert')).toHaveTextContent('did not load here');
  expect(screen.getByRole('link', { name: 'Open on its own site' })).toHaveAttribute('href', product.labelUrl);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Page 1 of 33')).toBeInTheDocument();
});
