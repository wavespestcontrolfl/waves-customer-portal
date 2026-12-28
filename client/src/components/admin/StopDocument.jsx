// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from 'react';
import StopSheet from './StopSheet';
import { InlineSearchInput } from '../InlineSearchInput';
import usePinch from '../../hooks/usePinch';
import { drawPage, findInDocument, marksOnPage, openProductDocument } from '../../lib/pdfDocument';

const ZOOMS = [1, 1.5, 2, 3];
const MOST = ZOOMS[ZOOMS.length - 1];
const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 };
const asLink = (D) => ({ ...D.action, flex: 1, boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none' });

function useProductDocument(productId, type, url) {
  const [state, setState] = useState({ pdf: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let opened = null;
    setState({ pdf: null, failed: false });
    openProductDocument(productId, type, url, controller.signal).then((pdf) => {
      if (controller.signal.aborted) { pdf.loadingTask.destroy(); return; }
      opened = pdf;
      setState({ pdf, failed: false });
    }, () => { if (!controller.signal.aborted) setState({ pdf: null, failed: true }); });
    return () => { controller.abort(); opened?.loadingTask.destroy(); };
  }, [productId, type, url, attempt]);
  return { ...state, retry: () => setAttempt((count) => count + 1) };
}

// The page on screen gives its memory back before the next takes its place: phones run out of it.
function putCanvas(holder, canvas) {
  for (const old of holder.querySelectorAll('canvas')) old.width = 0;
  holder.replaceChildren(...(canvas ? [canvas] : []));
}

// One page, drawn to the sheet's width times `zoom`, with the searched words marked. A larger page scrolls inside its frame.
// Until it is drawn the page before stays, dimmed, so the sheet does not jump. At another size the page and its marks stay as they are.
function DocumentPage({ pdf, page, zoom, onZoom, words, D }) {
  const frameRef = useRef(null);
  const sheetRef = useRef(null);
  const holderRef = useRef(null);
  const [state, setState] = useState({ marks: [], status: 'drawing' });
  usePinch({ frame: frameRef, sheet: sheetRef, zoom, most: MOST, onZoom });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setState((before) => ({ ...before, marks: before.page === page && before.words === words ? before.marks : [], status: 'drawing' }));
    (async () => {
      try {
        const [canvas, marks] = await Promise.all([
          drawPage(pdf, page, frameRef.current.clientWidth * zoom, signal),
          marksOnPage(pdf, page, words).catch(() => []), // a page without its marks still reads
        ]);
        if (signal.aborted) return;
        Object.assign(canvas.style, { display: 'block', width: '100%' });
        putCanvas(holderRef.current, canvas);
        setState({ marks, page, words, status: 'drawn' });
      } catch {
        if (signal.aborted) return;
        putCanvas(holderRef.current, null);
        setState({ marks: [], status: 'failed' });
      }
    })();
    return () => controller.abort();
  }, [pdf, page, zoom, words]);
  const showFirst = useCallback((mark) => mark?.scrollIntoView?.({ block: 'center', inline: 'center' }), []);
  return <>
    {state.status === 'failed' && <p role="alert">This page did not draw.</p>}
    <div ref={frameRef} tabIndex={0} role="group" aria-label={`Page ${page}`} aria-busy={state.status === 'drawing'} style={{ overflowX: 'auto', touchAction: 'pan-x pan-y', border: `1px solid ${D.border}` }}>
      <div ref={sheetRef} style={{ position: 'relative', width: `${zoom * 100}%`, opacity: state.status === 'drawing' && state.page !== page ? 0.2 : 1 }}>
        <div ref={holderRef} />
        {state.marks.map((mark, index) => <span key={index} ref={index === 0 ? showFirst : undefined} data-testid="found-words" style={{ position: 'absolute', ...mark, background: D.action.background, opacity: 0.4 }} />)}
      </div>
    </div>
  </>;
}

function searchResult({ words, pages, hasText, failed }, page) {
  if (failed) return 'The search did not finish. Try again.';
  if (!hasText) return 'This document is a picture, so its words cannot be searched.';
  if (!pages.length) return `"${words}" was not found in this document.`;
  const at = pages.indexOf(page);
  const total = `"${words}" is on ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`;
  return at < 0 ? `${total}.` : `${total}. This is ${at + 1} of ${pages.length}.`;
}

function DocumentSearch({ pdf, page, found, setFound, onPage, D }) {
  const [words, setWords] = useState('');
  const [busy, setBusy] = useState(false);
  const search = async (event) => {
    event.preventDefault();
    const wanted = words.trim();
    if (!wanted) { setFound(null); return; }
    setBusy(true);
    try {
      const result = await findInDocument(pdf, wanted);
      setFound({ words: wanted, ...result });
      if (result.pages.length) onPage(result.pages[0]);
    } catch {
      setFound({ words: wanted, failed: true });
    }
    setBusy(false);
  };
  const next = found?.pages?.find((number) => number > page) ?? found?.pages?.[0];
  return <>
    <form onSubmit={search} style={{ ...row, flexWrap: 'nowrap' }}>
      <InlineSearchInput value={words} onChange={(event) => setWords(event.target.value)} aria-label="Search this document" enterKeyHint="search" wrapStyle={{ flex: 1 }}
        style={{ width: '100%', boxSizing: 'border-box', minHeight: 48, padding: '0 12px', borderRadius: 8, border: `1px solid ${D.inputBorder}`, background: D.input, color: D.text, fontSize: 16 }} />
      <button type="submit" disabled={busy} style={D.action}>Find</button>
    </form>
    {(busy || found) && <div style={{ ...row, justifyContent: 'space-between' }}>
      <span role="status">{busy ? 'Searching…' : searchResult(found, page)}</span>
      {!busy && found.pages?.length > 1 && <button type="button" onClick={() => onPage(next)} style={D.action}>Next match</button>}
    </div>}
  </>;
}

function Step({ label, blocked, onClick, D }) {
  return <button type="button" disabled={blocked} onClick={onClick} style={{ ...D.action, flex: 1, opacity: blocked ? 0.4 : 1 }}>{label}</button>;
}

function PageTurner({ page, total, onPage, D }) {
  return <div style={{ ...row, flexWrap: 'nowrap', fontSize: 16 }}>
    <Step label="Previous" blocked={page <= 1} onClick={() => onPage(page - 1)} D={D} />
    <span style={{ flex: 1, textAlign: 'center', whiteSpace: 'nowrap' }}>Page {page} of {total}</span>
    <Step label="Next" blocked={page >= total} onClick={() => onPage(page + 1)} D={D} />
  </div>;
}

// Saves the copy already open here, so it needs no second read and no other site.
function Download({ pdf, name, D }) {
  const [failed, setFailed] = useState(false);
  const save = async () => {
    setFailed(false);
    try {
      const url = URL.createObjectURL(new Blob([await pdf.getData()], { type: 'application/pdf' }));
      Object.assign(document.createElement('a'), { href: url, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch { setFailed(true); }
  };
  return <>
    <button type="button" onClick={save} style={D.action}>Download</button>
    {failed && <p role="alert" style={{ margin: 0 }}>The download did not start. Try again.</p>}
  </>;
}

function OwnSite({ url, D }) {
  return <a href={url} target="_blank" rel="noreferrer" style={asLink(D)}>Open on its own site</a>;
}

/** A product's label or safety sheet, over the screen. It opens at `start` when one page was asked for, or at the page on file when
 *  there is exactly one; with more, each is a button, since the portal cannot tell which one the technician needs. */
export function DocumentSheet({ product, type, title, url, page: start, onClose, D }) {
  const sections = (type === 'label' && product.labelSections) || [];
  const { pdf, failed, retry } = useProductDocument(product.id, type, url);
  const [page, setPage] = useState(start || (sections.length === 1 ? sections[0].page : 1));
  const [zoom, setZoom] = useState(1);
  const [found, setFound] = useState(null);
  const total = pdf?.numPages || 0;
  const shown = Math.min(page, total);
  return <StopSheet title={title} onClose={onClose} D={D} footer={pdf && <PageTurner page={shown} total={total} onPage={setPage} D={D} />}>
    <div style={{ display: 'grid', gap: 12, fontSize: 16 }}>
      {!pdf && !failed && <p role="status" style={{ margin: 0 }}>Loading…</p>}
      {failed && <><p role="alert" style={{ margin: 0 }}>This document did not load here. Its own site may still open it.</p><button type="button" onClick={retry} style={D.action}>Try again</button></>}
      {pdf && <>
        {sections.length > 0 && <div style={row}>{sections.map((section) => <button key={section.title} type="button" onClick={() => setPage(section.page)} style={D.action}>{section.title}, page {section.page}</button>)}</div>}
        <DocumentSearch pdf={pdf} page={shown} found={found} setFound={setFound} onPage={setPage} D={D} />
        <DocumentPage pdf={pdf} page={shown} zoom={zoom} onZoom={setZoom} words={found?.words || ''} D={D} />
        <div style={row}>
          <Step label="Larger" blocked={zoom >= MOST} onClick={() => setZoom(ZOOMS.find((size) => size > zoom))} D={D} />
          <Step label="Smaller" blocked={zoom <= 1} onClick={() => setZoom(ZOOMS.findLast((size) => size < zoom))} D={D} />
        </div>
        <Download pdf={pdf} name={`${title.replace(/[\\/:*?"<>|]+/g, '')}.pdf`} D={D} />
      </>}
      <OwnSite url={url} D={D} />
    </div>
  </StopSheet>;
}

/** The Label and Safety sheet buttons of a product on a stop. */
export default function StopDocuments({ product, D }) {
  const [open, setOpen] = useState(null);
  const documents = [
    { type: 'label', button: 'Label', url: product.labelUrl },
    { type: 'sds', button: 'Safety sheet', url: product.sdsUrl },
  ].filter((document) => document.url);
  if (!documents.length) return null;
  return <div style={{ display: 'flex', gap: 8 }}>
    {documents.map((document) => <button key={document.type} type="button" onClick={() => setOpen(document)} style={{ ...D.action, minWidth: 88 }}>{document.button}</button>)}
    {open && <DocumentSheet product={product} type={open.type} url={open.url} title={`${product.name}: ${open.button.toLowerCase()}`} onClose={() => setOpen(null)} D={D} />}
  </div>;
}
