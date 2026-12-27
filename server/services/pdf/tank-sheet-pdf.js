// The lawn mixing sheet as a PDF: the same words as the screen (shared/tank-sheet.cjs), on the SOP's page (rows-pdf.js).
const { buildTankSheet } = require('../../../shared/tank-sheet.cjs');
const { renderRowsPdf } = require('./rows-pdf');
const { etDateString } = require('../../utils/datetime-et');

// A line of the sheet as lines of the PDF. The rules that stay closed on screen are open here.
function blockLines(block) {
  if (block.name) return [{ text: `${block.name}: ${block.value}` }];
  if (block.fact) return [{ text: `${block.fact}: ${block.text}` }, ...block.alerts.map(text => ({ text, alert: true, bold: true }))];
  if (block.heading) return [{ text: block.heading, bold: true }, ...block.lines.map(text => ({ text, alert: true }))];
  if (block.links) return block.links.map(({ text, href }) => ({ text, url: href }));
  return [{ text: block.text, alert: /alert/.test(block.tone), bold: /strong/.test(block.tone) }];
}

async function tankSheetPdf(plan, safetyRules) {
  const sheet = buildTankSheet(plan, safetyRules);
  const today = etDateString();
  const buffer = await renderRowsPdf({
    title: sheet.title, eyebrow: 'Protocol reference', reference: today, tagline: 'Tank mixing reference', footer: `${plan.month}  /  ${today}`,
    sections: [{ lines: [{ text: sheet.subtitle }] },
      ...sheet.sections.map(({ title, amount, blocks }) => ({ title, lines: [...(amount ? [{ text: amount, bold: true }] : []), ...blocks.flatMap(blockLines)] }))],
  });
  return { buffer, filename: `waves-lawn-mix-${plan.month.toLowerCase()}-${today}.pdf` };
}

module.exports = { tankSheetPdf };
