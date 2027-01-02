/**
 * The estimate PDF prints as soon as its page is finished, in a real browser. Every customer picture must be in the
 * file, however late it arrives, and a picture that fails must still be counted.
 * Skips when no Playwright Chromium is installed (CI image without browsers).
 */
process.env.JWT_SECRET = 'qa-estimate-pdf-ready';
const fs = require('fs');
const http = require('http');

let chromium = null;
try {
  ({ chromium } = require('playwright'));
  if (!fs.existsSync(chromium.executablePath())) chromium = null;
} catch { chromium = null; }

const { renderEstimateDocumentPdf } = require('../services/pdf/estimate-doc-pdf');

const maybe = chromium ? test : test.skip;
const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// Like the real page: the document is drawn after its data arrives, then asks for more, and a picture that fails is
// counted and replaced by nothing. Chromium waits for a picture that is already on the page, so the picture here is only
// added once a second, slow answer arrives.
const PAGE = `<!doctype html><body><script>
  window.__WAVES_PDF_IMAGE_FAILURES = 0;
  fetch('/data').then((r) => r.json()).then(() => {
    document.body.innerHTML = '<div class="estimate-document-v1">Estimate</div>';
    return fetch('/more');
  }).then((r) => r.json()).then(() => {
    const picture = new Image();
    picture.onerror = () => { window.__WAVES_PDF_IMAGE_FAILURES = 1; picture.remove(); };
    picture.src = '/picture';
    document.querySelector('.estimate-document-v1').append(picture);
  });
</script></body>`;

let server; let picture;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url.startsWith('/data')) return setTimeout(() => res.end('{}'), 150);
    if (req.url.startsWith('/more')) return setTimeout(() => res.end('{}'), 700);
    if (req.url.startsWith('/picture')) {
      return setTimeout(() => {
        res.writeHead(picture.status, { 'Content-Type': 'image/png' });
        res.end(picture.status === 200 ? PICTURE : undefined);
      }, picture.delay);
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(PAGE);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  process.env.SERVICE_REPORT_PDF_BASE_URL = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => { server.close(resolve); }));

const render = () => renderEstimateDocumentPdf({ token: 'a'.repeat(64) }, { failOnImageErrors: true });

maybe('a picture the page adds late is in the PDF', async () => {
  picture = { status: 200, delay: 300 };
  const pdf = await render();
  expect(pdf.includes('/Subtype /Image')).toBe(true);
}, 30000);

maybe('a picture that is added late and fails still stops the send', async () => {
  picture = { status: 500, delay: 300 };
  await expect(render()).rejects.toMatchObject({ code: 'estimate_doc_image_failed', imageFailures: 1 });
}, 30000);
