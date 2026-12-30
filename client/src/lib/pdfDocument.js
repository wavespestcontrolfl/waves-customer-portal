import { adminFetch } from './adminFetch';
import { requestReason } from './requestReason';

// PDF.js loads only when a document opens. The older-browser build: crews' phones are not all on the newest system.
async function reader() {
  const [pdfjs, worker] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.min.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

/** A catalog product's label or safety sheet (`type`: label | sds), read through the portal. `url` is the one the screen names:
 *  the server answers that file or none, so an older SOP never opens a newer label as its own. Close it with `.loadingTask.destroy()`. */
export async function openProductDocument(productId, type, url, signal) {
  const [response, pdfjs] = await Promise.all([
    adminFetch(`/tech/knowledge/products/${encodeURIComponent(productId)}/documents/${type}?${new URLSearchParams({ url })}`, { signal }),
    reader(),
  ]);
  if (!response.ok) throw new Error(requestReason("", response.status));
  return read(pdfjs, await response.arrayBuffer());
}

/** A PDF the page already holds. Close it with `.loadingTask.destroy()`. */
export async function openPdfBlob(blob) {
  const [bytes, pdfjs] = await Promise.all([blob.arrayBuffer(), reader()]);
  return read(pdfjs, bytes);
}

function read(pdfjs, bytes) {
  const data = new Uint8Array(bytes);
  // Pictures in some scanned formats are read by script files the build puts beside the app (vite.config.js).
  return pdfjs.getDocument({ data, wasmUrl: `/assets/pdfjs-${pdfjs.version}/`, useWasm: false, verbosity: 0 }).promise;
}

const plain = (text) => text.replace(/\s+/g, ' ').toLowerCase();
const wantedOf = (words) => plain(words).trim();
const piecesOf = async (pdf, number) => (await (await pdf.getPage(number)).getTextContent()).items;

/** The pages whose text has `words`, and whether the document has any text at all (a scanned one may not). */
export async function findInDocument(pdf, words) {
  const wanted = wantedOf(words);
  const pages = [];
  let hasText = false;
  for (let number = 1; number <= pdf.numPages; number += 1) {
    const text = plain((await piecesOf(pdf, number)).map((piece) => (piece.str || '') + (piece.hasEOL ? ' ' : '')).join(''));
    hasText = hasText || text.trim() !== '';
    if (text.includes(wanted)) pages.push(number);
  }
  return { pages, hasText };
}

/** Where the text that holds `words` sits on a page, in percent of the page. Words split over two pieces mark nothing. */
export async function marksOnPage(pdf, number, words) {
  const wanted = wantedOf(words);
  if (!wanted) return [];
  const view = (await pdf.getPage(number)).getViewport({ scale: 1 });
  return (await piecesOf(pdf, number)).filter((piece) => plain(piece.str || '').includes(wanted)).map((piece) => {
    const [x, y] = piece.transform.slice(4);
    const [x1, y1] = view.convertToViewportPoint(x, y - piece.height * 0.2);
    const [x2, y2] = view.convertToViewportPoint(x + piece.width, y + piece.height);
    const share = (from, to, whole) => `${(Math.abs(to - from) / whole) * 100}%`;
    return { left: share(0, Math.min(x1, x2), view.width), top: share(0, Math.min(y1, y2), view.height), width: share(x1, x2, view.width), height: share(y1, y2, view.height) };
  });
}

// iOS closes an app that takes too much memory, and the page before stays until the next one is drawn.
const MAX_PIXELS = 6e6;

/** One page as its own new canvas, `cssWidth` wide: PDF.js refuses two drawings on one canvas. `signal` stops it. */
export async function drawPage(pdf, number, cssWidth, signal, maxPixels = MAX_PIXELS) {
  const page = await pdf.getPage(number);
  signal.throwIfAborted();
  const { width, height } = page.getViewport({ scale: 1 });
  const wanted = (cssWidth * (window.devicePixelRatio || 1)) / width;
  const viewport = page.getViewport({ scale: Math.min(wanted, Math.sqrt(maxPixels / (width * height))) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const task = page.render({ canvas, viewport });
  signal.addEventListener('abort', () => task.cancel(), { once: true });
  await task.promise;
  return canvas;
}
