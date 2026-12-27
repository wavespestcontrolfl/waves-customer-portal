// admin-ui-standard: v1
// A PDF inside the portal, page under page. PDF.js draws it, since a phone shows only the first page of one in a frame.
import { useEffect, useRef, useState } from "react";
import { drawPage, openPdfBlob } from "../lib/pdfDocument";
import { isNativeApp } from "../native/nativeFile";
import ActionSlider from "./admin/ActionSlider";
import { canSharePdf, sharePdf } from "./PdfActions";
import { downloadPdfBlob } from "./staffDocuments/common";
import { ActionFeedback, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "./ui";

const ZOOMS = [1, 1.5, 2, 3];
const MOST = ZOOMS[ZOOMS.length - 1];
// Several pages are on screen at once, so each gets less than a page shown alone: iOS closes an app that takes too much memory.
const PAGE_PIXELS = 4e6;

// Giving a canvas no width gives its memory back at once.
function show(holder, canvas) {
  for (const old of holder.querySelectorAll("canvas")) old.width = 0;
  holder.replaceChildren(...(canvas ? [canvas] : []));
}

// A page is drawn when it comes near and gives its memory back when it leaves. At another size it stays, stretched, until it is drawn again.
function Page({ pdf, number, width, shape, frame }) {
  const holder = useRef(null);
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const box = holder.current;
    const watch = new IntersectionObserver((entries) => setNear(entries[entries.length - 1].isIntersecting), { root: frame.current, rootMargin: "200px" });
    watch.observe(box);
    return () => { watch.disconnect(); show(box, null); };
  }, [frame]);
  useEffect(() => {
    if (!near) { show(holder.current, null); return undefined; }
    const drawing = new AbortController();
    const { signal } = drawing;
    setFailed(false);
    drawPage(pdf, number, width, signal, PAGE_PIXELS).then((canvas) => {
      if (signal.aborted) { canvas.width = 0; return; }
      Object.assign(canvas.style, { display: "block", width: "100%" });
      show(holder.current, canvas);
    }, () => { if (!signal.aborted) setFailed(true); });
    return () => drawing.abort();
  }, [pdf, number, width, near]);
  return <>
    {failed && <ActionFeedback error>This page did not draw.</ActionFeedback>}
    <div ref={holder} role="img" aria-label={`Page ${number}`} className="border border-hairline border-zinc-200 bg-[white]" style={{ aspectRatio: shape }} />
  </>;
}

const spread = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
const middle = ([a, b], box) => ({ x: (a.clientX + b.clientX) / 2 - box.left, y: (a.clientY + b.clientY) / 2 - box.top });

// Two fingers enlarge the pages, not the whole app, which iOS closes for the memory that takes. The spot between them stays between them.
// Listeners are native: React's touchmove is passive and could not stop the app from growing too.
function usePinch(frame, sheet, zoom, width, onZoom) {
  const live = useRef(null);
  live.current = { zoom, width, onZoom };
  useEffect(() => {
    const box = frame.current;
    const dialog = box.closest('[role="dialog"]');
    let start = null;
    const down = ({ touches }) => {
      if (touches.length !== 2) return;
      const at = middle(touches, box.getBoundingClientRect());
      start = { spread: spread(touches), zoom: live.current.zoom, x: box.scrollLeft + at.x, y: box.scrollTop + at.y };
      start.now = start.zoom;
    };
    const move = (event) => {
      if (!start || event.touches.length !== 2) return;
      event.preventDefault();
      start.now = Math.min(MOST, Math.max(1, start.zoom * (spread(event.touches) / start.spread)));
      const at = middle(event.touches, box.getBoundingClientRect());
      sheet.current.style.width = `${live.current.width * start.now}px`;
      box.scrollLeft = start.x * (start.now / start.zoom) - at.x;
      box.scrollTop = start.y * (start.now / start.zoom) - at.y;
    };
    const up = () => { if (start) live.current.onZoom(start.now); start = null; };
    const still = (event) => event.preventDefault();
    box.addEventListener("touchstart", down, { passive: true });
    box.addEventListener("touchmove", move, { passive: false });
    box.addEventListener("touchend", up);
    box.addEventListener("touchcancel", up);
    dialog.addEventListener("gesturestart", still);
    return () => {
      box.removeEventListener("touchstart", down);
      box.removeEventListener("touchmove", move);
      box.removeEventListener("touchend", up);
      box.removeEventListener("touchcancel", up);
      dialog.removeEventListener("gesturestart", still);
    };
  }, [frame, sheet]);
}

function usePdf(blob) {
  const [state, setState] = useState({});
  useEffect(() => {
    let current = true;
    let pdf = null;
    (async () => {
      try {
        pdf = await openPdfBlob(blob);
        const { width, height } = (await pdf.getPage(1)).getViewport({ scale: 1 });
        if (current) setState({ pdf, shape: `${width} / ${height}` });
      } catch { if (current) setState({ failed: true }); }
      if (!current) pdf?.loadingTask.destroy();
    })();
    return () => { current = false; pdf?.loadingTask.destroy(); };
  }, [blob]);
  return state;
}

// A computer prints the file itself. A phone prints from Share.
const canPrint = () => !isNativeApp() && window.matchMedia("(pointer: fine)").matches;
function printPdf(blob) {
  const url = URL.createObjectURL(blob);
  const frame = document.createElement("iframe");
  Object.assign(frame.style, { position: "fixed", width: 0, height: 0, border: 0 });
  frame.onload = () => { frame.contentWindow.focus(); frame.contentWindow.print(); };
  frame.src = url;
  document.body.append(frame);
  // Taking the frame away would close the print window with it.
  setTimeout(() => { frame.remove(); URL.revokeObjectURL(url); }, 10 * 60_000);
}

/** `pdf` is { blob, filename }. */
export default function PdfViewer({ title, pdf: { blob, filename }, onClose }) {
  const { pdf, shape, failed } = usePdf(blob);
  const frame = useRef(null);
  const sheet = useRef(null);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const [error, setError] = useState("");
  // A phone that is turned gives the pages another width.
  useEffect(() => {
    if (!pdf) return undefined;
    const fit = () => setWidth(frame.current.clientWidth);
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [pdf]);
  usePinch(frame, sheet, zoom, width, setZoom);
  const act = (run) => async () => { setError(""); try { await run(); } catch { setError("That did not work. Try again."); } };
  return (
    <Dialog open size="lg" layer={130} aria-label={title} onClose={onClose}>
      <DialogHeader onClose={onClose}><DialogTitle>{title}</DialogTitle></DialogHeader>
      <DialogBody className="flex min-h-0 flex-col overflow-hidden">
        {failed && <ActionFeedback error>Could not open this file here. Download it instead.</ActionFeedback>}
        {!pdf && !failed && <ActionFeedback>Loading</ActionFeedback>}
        <div ref={frame} tabIndex={0} role="group" aria-label="Pages" className="min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable] u-focus-ring" style={{ touchAction: "pan-x pan-y" }}>
          <div ref={sheet} className="grid gap-3" style={{ width: width * zoom }}>
            {width > 0 && Array.from({ length: pdf.numPages }, (_, i) => <Page key={i} pdf={pdf} number={i + 1} width={width * zoom} shape={shape} frame={frame} />)}
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <div className="min-w-0 flex-1">
          {error && <ActionFeedback error className="mb-2">{error}</ActionFeedback>}
          <ActionSlider label="Document" actions={[
            { key: "download", label: "Download", onClick: act(() => downloadPdfBlob(blob, filename)) },
            canSharePdf() && { key: "share", label: "Share", onClick: act(() => sharePdf({ blob, filename })) },
            canPrint() && { key: "print", label: "Print", onClick: () => printPdf(blob) },
            { key: "larger", label: "Larger", disabled: !pdf || zoom >= MOST, onClick: () => setZoom(ZOOMS.find((size) => size > zoom)) },
            { key: "smaller", label: "Smaller", disabled: !pdf || zoom <= 1, onClick: () => setZoom(ZOOMS.findLast((size) => size < zoom)) },
          ]} />
        </div>
      </DialogFooter>
    </Dialog>
  );
}
