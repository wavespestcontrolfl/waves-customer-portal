// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { findInDocument, marksOnPage } from './pdfDocument';

// The real reader on a real label of ours, so a PDF.js update that drops something we call fails here.
let pdf;
beforeAll(async () => {
  pdfjs.GlobalWorkerOptions.workerSrc = createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const data = new Uint8Array(readFileSync(fileURLToPath(new URL('../../public/labels/lesco-13-0-13-510245WB-label.pdf', import.meta.url))));
  pdf = await pdfjs.getDocument({ data, verbosity: 0 }).promise;
});
afterAll(() => pdf?.loadingTask.destroy());

test('words are found whatever their case or spacing, and marked inside the page', async () => {
  expect(await findInDocument(pdf, '  soluble   POTASH ')).toEqual({ pages: [1], hasText: true });
  expect(await findInDocument(pdf, 'chinch bug')).toEqual({ pages: [], hasText: true });
  const marks = await marksOnPage(pdf, 1, 'potash');
  expect(marks.length).toBeGreaterThan(0);
  for (const mark of marks) for (const side of Object.values(mark)) {
    expect(parseFloat(side)).toBeGreaterThan(0);
    expect(parseFloat(side)).toBeLessThan(100);
  }
  expect(await marksOnPage(pdf, 1, '')).toEqual([]);
});
