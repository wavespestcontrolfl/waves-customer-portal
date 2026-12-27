'use strict';

// A product's label or safety sheet through the portal: staff only, the catalog's own address only, and honest when it fails.
const mockCatalog = new Map();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/knowledge/wiki-qa', () => ({ query: jest.fn(), lookup: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => (req.headers['x-role'] === 'signed-out' ? res.status(401).json({ error: 'Sign in' }) : next()),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../models/db', () => jest.fn(() => ({
  where: ({ id }) => ({ first: async () => { if (id.startsWith('e')) throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); return mockCatalog.get(id); } }),
})));
jest.mock('../services/estimate-product-docs', () => ({ readProductDocument: jest.fn() }));
jest.mock('../services/photos', () => ({ getPhotoBuffer: jest.fn() }));

const express = require('express');
const PhotoService = require('../services/photos');
const { copyKey } = require('../services/product-document-cache');
const { readProductDocument } = require('../services/estimate-product-docs');

const id = (n, first = 'a') => `${first}${String(n).padStart(7, '0')}-0000-4000-8000-000000000000`;
const PDF = Buffer.from('%PDF-1.7 sample');
let server;
const get = (path, role = 'technician') => fetch(`http://127.0.0.1:${server.address().port}/k/products/${path}`, { headers: { 'x-role': role } });

beforeAll(async () => {
  const app = express().use('/k', require('../routes/tech-knowledge'));
  app.use((err, _req, res, _next) => res.status(500).json({ error: 'failed' }));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
});
afterAll(() => new Promise((resolve) => { server.close(resolve); }));
beforeEach(() => { jest.clearAllMocks(); readProductDocument.mockResolvedValue(PDF); PhotoService.getPhotoBuffer.mockRejectedValue(new Error('NoSuchKey')); });

test('a signed-in technician reads the catalog\'s document, and its maker is asked once', async () => {
  mockCatalog.set(id(1), { label_url: 'https://maker.example/1.pdf', sds_url: 'https://maker.example/1-sds.pdf' });
  const [first, second] = await Promise.all([get(`${id(1)}/documents/label`), get(`${id(1)}/documents/label`)]);
  for (const response of [first, second]) {
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('cache-control')).toContain('private');
    expect(Buffer.from(await response.arrayBuffer()).equals(PDF)).toBe(true);
  }
  expect(readProductDocument.mock.calls.map(([url]) => url)).toEqual(['https://maker.example/1.pdf']);
  await get(`${id(1)}/documents/sds`);
  expect(readProductDocument).toHaveBeenLastCalledWith('https://maker.example/1-sds.pdf', undefined);
});

test('signed out reads nothing', async () => {
  expect((await get(`${id(1)}/documents/label`, 'signed-out')).status).toBe(401);
  expect(readProductDocument).not.toHaveBeenCalled();
});

test('no such product, document or kind is not found, and nothing is fetched', async () => {
  mockCatalog.set(id(2), { label_url: null, sds_url: null, best_price: 'https://maker.example/price.pdf' });
  for (const path of [`${id(9)}/documents/label`, `${id(2)}/documents/label`, `${id(2)}/documents/best_price`, `${id(2)}/documents/constructor`, 'not-an-id/documents/label']) {
    expect((await get(path)).status).toBe(404);
  }
  expect(readProductDocument).not.toHaveBeenCalled();
});

test('a maker that refuses is a 502 and is asked again next time; our own database failing is not blamed on it', async () => {
  mockCatalog.set(id(3), { label_url: 'https://maker.example/3.pdf' });
  readProductDocument.mockRejectedValueOnce(Object.assign(new Error('returned HTTP 403'), { code: 'X' }));
  expect((await get(`${id(3)}/documents/label`)).status).toBe(502);
  expect((await get(`${id(3)}/documents/label`)).status).toBe(200);
  expect((await get(`${id(4, 'e')}/documents/label`)).status).toBe(500);
});

test('the memory it keeps is bounded: the oldest file goes first', async () => {
  const large = Buffer.alloc(9 * 1024 * 1024);
  readProductDocument.mockResolvedValue(large);
  for (let n = 10; n < 15; n += 1) {
    mockCatalog.set(id(n), { label_url: `https://maker.example/${n}.pdf` });
    await (await get(`${id(n)}/documents/label`)).arrayBuffer();
  }
  readProductDocument.mockClear();
  await (await get(`${id(14)}/documents/label`)).arrayBuffer();
  expect(readProductDocument).not.toHaveBeenCalled();
  await (await get(`${id(10)}/documents/label`)).arrayBuffer();
  expect(readProductDocument).toHaveBeenCalledTimes(1);
});

test('the SiteOne label its site will not hand a server comes from the copy the portal carries', async () => {
  const siteOne = 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/d00001542-label/d00001542-label.pdf';
  mockCatalog.set(id(20), { label_url: siteOne });
  expect((await get(`${id(20)}/documents/label`)).status).toBe(200);
  const [[address]] = readProductDocument.mock.calls;
  expect(address).toMatch(/^\/labels\//);
  const bytes = await jest.requireActual('../services/estimate-product-docs').readProductDocument(address);
  // The pages on file (dilution chart, perimeter, lawn rates) were read from exactly this file.
  expect(require('crypto').createHash('sha256').update(bytes).digest('hex')).toBe('bb8c457a02cbc140caf4b82f0973a485e61b1a8f25eaf81da77e0fcd006dd50b');
  const { labelSections } = require('../services/protocol-product-documents');
  expect(labelSections({ name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120', formulation: 'flowable', label_url: siteOne }))
    .toContainEqual({ title: 'Outside and perimeter', page: 18 });
});

test('a file its site will not hand a server comes from our stored copy, and the maker is not asked', async () => {
  const url = 'https://www.siteone.com/medias/label.pdf';
  const copy = Buffer.from('%PDF-1.7 our copy');
  mockCatalog.set(id(21), { label_url: url });
  PhotoService.getPhotoBuffer.mockResolvedValue({ buffer: copy });
  const response = await get(`${id(21)}/documents/label`);
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer()).equals(copy)).toBe(true);
  expect(PhotoService.getPhotoBuffer.mock.calls[0][0]).toBe(copyKey(url));
  // The Mac script names its uploads the same way.
  expect(copyKey(url)).toBe(`product-documents/${require('crypto').createHash('sha256').update(url).digest('hex')}.pdf`);
  expect(readProductDocument).not.toHaveBeenCalled();
});

test('a stored copy that is not a PDF, or never arrives, falls through to the maker', async () => {
  mockCatalog.set(id(22), { label_url: 'https://maker.example/22.pdf' });
  PhotoService.getPhotoBuffer.mockResolvedValue({ buffer: Buffer.from('<html>') });
  expect(Buffer.from(await (await get(`${id(22)}/documents/label`)).arrayBuffer()).equals(PDF)).toBe(true);

  const { readDocument } = require('../services/product-document-cache');
  PhotoService.getPhotoBuffer.mockReturnValue(new Promise(() => {}));
  jest.useFakeTimers();
  try {
    const bytes = readDocument('https://maker.example/23.pdf');
    await jest.advanceTimersByTimeAsync(10 * 1000);
    expect((await bytes).equals(PDF)).toBe(true);
    // The slow download is cancelled, not left running.
    expect(PhotoService.getPhotoBuffer.mock.calls.at(-1)[1].signal.aborted).toBe(true);
  } finally { jest.useRealTimers(); }
});

test('cancelling a storage read stops the download itself', async () => {
  const { PassThrough } = require('stream');
  const { S3Client } = require('@aws-sdk/client-s3');
  const body = new PassThrough();
  const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({ Body: body, ContentType: 'application/pdf' });
  try {
    const stop = new AbortController();
    const read = jest.requireActual('../services/photos').getPhotoBuffer('product-documents/x.pdf', { maxBytes: 1024, signal: stop.signal });
    body.write('%PDF-');
    await new Promise(setImmediate);
    stop.abort();
    await expect(read).rejects.toThrow('Storage read aborted');
    expect(body.destroyed).toBe(true);
    expect(send.mock.calls[0][1]).toEqual({ abortSignal: stop.signal });
  } finally { send.mockRestore(); }
});

describe('the document the screen names', () => {
  const named = (productId, type, url) => get(`${productId}/documents/${type}?${new URLSearchParams({ url })}`);

  test('is the one that opens, and an edition the portal no longer holds opens nothing', async () => {
    mockCatalog.set(id(30), { name: 'Fixture', label_url: 'https://maker.example/new.pdf', sds_url: 'https://maker.example/sds.pdf' });
    expect((await named(id(30), 'label', 'https://maker.example/new.pdf')).status).toBe(200);
    // The link of a label page names the file and the page.
    expect((await named(id(30), 'label', 'https://maker.example/new.pdf#page=5')).status).toBe(200);
    readProductDocument.mockClear();
    // An SOP saved with a finished visit names the label of that day.
    for (const url of ['https://maker.example/old.pdf', 'https://maker.example/sds.pdf', 'http://169.254.169.254/']) {
      expect((await named(id(30), 'label', url)).status).toBe(404);
    }
    expect(readProductDocument).not.toHaveBeenCalled();
  });

  test('a label the portal carries itself is known by its full address', async () => {
    mockCatalog.set(id(31), { label_url: '/labels/fixture.pdf' });
    expect((await named(id(31), 'label', 'https://portal.wavespestcontrol.com/labels/fixture.pdf')).status).toBe(200);
    expect(readProductDocument).toHaveBeenCalledWith('/labels/fixture.pdf', undefined);
  });

  test('a label kept for reading, of a product the catalog does not have, opens by its own id', async () => {
    const { referenceList } = require('../services/protocol-product-documents');
    const dust = referenceList([]).find((reference) => reference.epa === '73079-12');
    expect((await named(dust.id, 'label', dust.labelUrl)).status).toBe(200);
    expect((await named(dust.id, 'sds', dust.sdsUrl)).status).toBe(200);
    const archived = referenceList([]).find((reference) => reference.archived);
    expect((await get(`${archived.id}/documents/sds`)).status).toBe(404);
    expect((await get('document-0-0/documents/label')).status).toBe(404);
  });
});
