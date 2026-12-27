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

// A page is drawn when it comes near and gives its memory back when it leaves: phones run out of it.
function Page({ pdf, number, width, shape }) {
  const holder = useRef(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let drawing = null;
    const clear = () => {
      drawing?.abort();
      drawing = null;
      for (const canvas of holder.current?.querySelectorAll("canvas") || []) canvas.width = 0;
      holder.current?.replaceChildren();
    };
    const draw = () => {
      const { signal } = drawing = new AbortController();
      setFailed(false);
      drawPage(pdf, number, width, signal).then((canvas) => {
        if (signal.aborted) return;
        Object.assign(canvas.style, { display: "block", width: "100%" });
        holder.current.replaceChildren(canvas);
      }, () => { if (!signal.aborted) setFailed(true); });
    };
    const near = new IntersectionObserver(([entry]) => { clear(); if (entry.isIntersecting) draw(); }, { rootMargin: "600px" });
    near.observe(holder.current);
    return () => { near.disconnect(); clear(); };
  }, [pdf, number, width]);
  return <>
    {failed && <ActionFeedback error>This page did not draw.</ActionFeedback>}
    <div ref={holder} role="img" aria-label={`Page ${number}`} className="border border-hairline border-zinc-200 bg-[white]" style={{ width, aspectRatio: shape }} />
  </>;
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
  const [zoom, setZoom] = useState(0);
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
  const act = (run) => async () => { setError(""); try { await run(); } catch { setError("That did not work. Try again."); } };
  return (
    <Dialog open size="lg" layer={130} aria-label={title} onClose={onClose}>
      <DialogHeader onClose={onClose}><DialogTitle>{title}</DialogTitle></DialogHeader>
      <DialogBody className="[scrollbar-gutter:stable]">
        {failed && <ActionFeedback error>Could not open this file here. Download it instead.</ActionFeedback>}
        {!pdf && !failed && <ActionFeedback>Loading</ActionFeedback>}
        <div ref={frame} tabIndex={0} role="group" aria-label="Pages" className="overflow-x-auto u-focus-ring">
          <div className="grid w-max gap-3">
            {width > 0 && Array.from({ length: pdf.numPages }, (_, i) => <Page key={i} pdf={pdf} number={i + 1} width={width * ZOOMS[zoom]} shape={shape} />)}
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
            { key: "larger", label: "Larger", disabled: !pdf || zoom === ZOOMS.length - 1, onClick: () => setZoom(zoom + 1) },
            { key: "smaller", label: "Smaller", disabled: !pdf || zoom === 0, onClick: () => setZoom(zoom - 1) },
          ]} />
        </div>
      </DialogFooter>
    </Dialog>
  );
}
