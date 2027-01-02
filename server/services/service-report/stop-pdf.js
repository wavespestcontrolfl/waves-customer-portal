'use strict';

/**
 * One PDF per stop (GATE_ONE_REPORT_PER_STOP): the PDFs of the stop's finished services as one file, the opened (or
 * first finished) one first. Each service keeps its own stored PDF; only what the customer downloads or is sent is
 * joined. Which services belong to a stop is stop-reports.js's rule.
 */
const { PDFDocument } = require('pdf-lib');
const logger = require('../logger');
const { parseJsonObject } = require('../job-costing');
const { visitWasPerformed } = require('../visit-outcomes');
const { oneReportPerStopLive } = require('../../config/feature-gates');
const { otherServices } = require('../stop-reports');

async function joinPdfs(files) {
  if (files.length < 2) return files[0];
  const joined = await PDFDocument.create();
  joined.setTitle('Waves Service Report');
  for (const file of files) {
    const source = await PDFDocument.load(file);
    (await joined.copyPages(source, source.getPageIndices())).forEach((page) => joined.addPage(page));
  }
  return Buffer.from(await joined.save());
}

/** This report's `pdf` with the stop's other services after it. Any doubt gives its own PDF, as with the gate off. */
async function wholeStopPdf(pdf, service, { load, held, render, conn }) {
  if (!oneReportPerStopLive() || !visitWasPerformed(parseJsonObject(service.structured_notes).visitOutcome)) return pdf;
  try {
    const listed = (await otherServices(service, conn)).filter(({ reportPath }) => reportPath);
    const others = await Promise.all(listed.map(async ({ reportPath }) => {
      const token = reportPath.split('/').pop();
      const record = await load({ report_view_token: token });
      return record && !(await held(record)) ? (await render(record.id, { token })).pdf : null;
    }));
    return await joinPdfs([pdf, ...others.filter(Boolean)]);
  } catch (err) {
    logger.warn(`[stop-pdf] report ${service.id} downloads on its own: ${err.code || err.name || 'error'}`);
    return pdf;
  }
}

module.exports = { joinPdfs, wholeStopPdf };
