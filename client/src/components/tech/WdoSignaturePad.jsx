// admin-ui-standard: v1
import { useRef, useState, useEffect, useCallback, useImperativeHandle } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { saveWdoSignature } from "../../lib/projectReportSave";
import { ActionFeedback, Button, Field, Input, UiSurface, useConfirmDialog } from "../ui";

/**
 * Licensee e-signature capture for WDO inspection reports. A WDO report is an
 * official FDACS-13645 filing and must carry the licensee signature before it
 * can be sent, so this gates the send buttons upstream. Draws to a canvas,
 * exports a PNG data URL, and POSTs to /admin/projects/:id/wdo-signature.
 */
const CANVAS_CSS_HEIGHT = 160;
const BOX = "grid gap-3 rounded-[14px] border border-solid border-zinc-200 p-3 text-14";

function missingFrom(drawn, name, idCard) {
  if (!drawn) return "Please sign in the signature box.";
  if (!name.trim()) return "Enter the licensee / inspector name.";
  return idCard.trim() ? "" : "Enter the inspector's FDACS ID card number.";
}

// onBusyChange (optional): reports the in-flight save/clear mutation so a host
// that can unmount this pad (the create sheet's sign step) can hold its exits
// until the POST/DELETE settles — leaving mid-mutation strands the caller with
// stale signed/unsigned state.
// captureRef (optional): the form around this pad saves the signature with its own button. The pad then shows
// no save button and gives that form `read()` (the signature, or throws what is missing), `clear()` and `signerName()`.
// waitReason (optional): why the signature cannot be saved yet. The ink stays in the box meanwhile.
export default function WdoSignaturePad({ projectId, signature, defaultSignerName = "", defaultSignerIdCard = "", waitReason, onChanged, onBusyChange, captureRef }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const isSigned = Boolean(signature?.signed);
  const canvasRef = useRef(null);
  const drawing = useRef(false);
  const hasDrawn = useRef(false);
  // Last completed-stroke snapshot (PNG data URL) so a viewport resize
  // mid-signature (rotation, iOS keyboard/URL-bar collapse) can restore the
  // ink instead of silently wiping it.
  const inkSnapshot = useRef(null);
  // Bumped on every canvas init: the restore's async image decode must not
  // land on a canvas that was cleared or re-inited after it started, or old
  // ink would resurrect over a Clear (and mark the pad drawn).
  const initGen = useRef(0);
  const [signerName, setSignerName] = useState(defaultSignerName);
  const [signerIdCard, setSignerIdCard] = useState(defaultSignerIdCard);
  const nameDirtyRef = useRef(false);
  const idDirtyRef = useRef(false);
  const [saving, setSavingState] = useState(false);
  const setSaving = (v) => { setSavingState(v); onBusyChange?.(v); };
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(!isSigned);

  useEffect(() => {
    if (!nameDirtyRef.current) setSignerName(defaultSignerName || "");
  }, [defaultSignerName]);

  useEffect(() => {
    if (!idDirtyRef.current) setSignerIdCard(defaultSignerIdCard || "");
  }, [defaultSignerIdCard]);

  const initCanvas = useCallback(({ preserveInk = false } = {}) => {
    const c = canvasRef.current;
    if (!c) return;
    const gen = ++initGen.current;
    // Size the bitmap from the rendered box (× devicePixelRatio): a fixed
    // 520×160 bitmap on a ~350px-wide phone box stretched the exported PNG
    // horizontally relative to what was actually signed, and rendered blurry
    // on Retina. Falls back to the width/height attributes pre-layout.
    const rect = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (rect.width > 0) {
      c.width = Math.round(rect.width * dpr);
      c.height = Math.round(CANVAS_CSS_HEIGHT * dpr);
    }
    const ctx = c.getContext("2d");
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.lineWidth = 2.2 * (rect.width > 0 ? dpr : 1);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#0f172a";
    hasDrawn.current = false;
    if (!preserveInk) {
      inkSnapshot.current = null;
      return;
    }
    // Restore the in-progress signature after a resize re-init. The bitmap
    // height is constant (CSS height × dpr), so drawing the snapshot scaled
    // by HEIGHT keeps the stroke aspect true — no stretching, which is what
    // the old wipe-on-resize existed to prevent. A narrower box may clip the
    // rightmost ink; the licensee can still Clear and restart.
    const snapshot = inkSnapshot.current;
    if (!snapshot) return;
    const img = new Image();
    img.onload = () => {
      const cur = canvasRef.current;
      // Stale-callback fence: a Clear or another resize re-init after this
      // decode started means this restore must not land (it would resurrect
      // cleared ink and mark the pad drawn).
      if (!cur || initGen.current !== gen) return;
      const scale = cur.height / (img.height || 1);
      cur.getContext("2d").drawImage(img, 0, 0, img.width * scale, cur.height);
      hasDrawn.current = true;
    };
    img.src = snapshot;
  }, []);

  useEffect(() => {
    if (editing) initCanvas();
  }, [editing, initCanvas]);

  // Re-size the bitmap when the rendered box changes (rotation, sheet
  // resize): strokes drawn after a resize would otherwise map against the
  // stale bitmap aspect and export distorted — the exact bug initCanvas
  // fixes at mount. Re-initing restores completed strokes from the snapshot
  // (height-scaled, aspect-true) so a rotation or iOS keyboard collapse
  // mid-signature no longer silently wipes the licensee's ink.
  useEffect(() => {
    if (!editing) return undefined;
    const c = canvasRef.current;
    if (!c || typeof ResizeObserver === "undefined") return undefined;
    let lastWidth = c.getBoundingClientRect().width;
    const ro = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentRect?.width || 0;
      if (width > 0 && Math.abs(width - lastWidth) > 1) {
        lastWidth = width;
        initCanvas({ preserveInk: true });
      }
    });
    ro.observe(c);
    return () => ro.disconnect();
  }, [editing, initCanvas]);

  function pointFor(e) {
    const c = canvasRef.current;
    const rect = c.getBoundingClientRect();
    const t = e.touches?.[0];
    const cx = t ? t.clientX : e.clientX;
    const cy = t ? t.clientY : e.clientY;
    return { x: (cx - rect.left) * (c.width / rect.width), y: (cy - rect.top) * (c.height / rect.height) };
  }
  function startDraw(e) {
    e.preventDefault();
    drawing.current = true;
    const ctx = canvasRef.current.getContext("2d");
    const p = pointFor(e);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
  }
  function moveDraw(e) {
    if (!drawing.current) return;
    e.preventDefault();
    const ctx = canvasRef.current.getContext("2d");
    const p = pointFor(e);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    hasDrawn.current = true;
  }
  function endDraw() {
    drawing.current = false;
    // Snapshot completed strokes for the resize-restore path.
    if (hasDrawn.current && canvasRef.current) {
      try {
        inkSnapshot.current = canvasRef.current.toDataURL("image/png");
      } catch {
        inkSnapshot.current = null;
      }
    }
  }

  function read() {
    const problem = missingFrom(hasDrawn.current, signerName, signerIdCard);
    if (problem) {
      canvasRef.current.scrollIntoView?.({ block: "center" });
      throw new Error(problem);
    }
    return { signature: canvasRef.current.toDataURL("image/png"), signer_name: signerName.trim(), signer_id_card: signerIdCard.trim() };
  }
  useImperativeHandle(captureRef, () => ({ read, clear: initCanvas, signerName: () => signerName.trim() }));

  async function save() {
    setSaving(true);
    setError("");
    try {
      const signed = await saveWdoSignature(projectId, read());
      setEditing(false);
      // AWAIT the host's handler inside the busy window — a host that only
      // refreshes on onChanged must not see busy end before it has the new
      // signed state (it could exit with stale unsigned metadata).
      await onChanged?.(signed);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function clearSaved() {
    if (!(await confirm("Remove the saved signature? The report can't be sent until it's signed again.", { confirmLabel: "Clear & re-sign" }))) return;
    setSaving(true);
    setError("");
    try {
      const r = await adminFetch(`/admin/projects/${projectId}/wdo-signature`, { method: "DELETE" });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || "Could not clear signature");
      }
      setEditing(true);
      // null = cleared; awaited for the same reason as save().
      await onChanged?.(null);
    } catch (e) {
      setError(e.message || "Could not clear signature");
    } finally {
      setSaving(false);
    }
  }

  const problem = waitReason || error;

  if (isSigned && !editing) {
    const when = signature.signed_at ? ` · ${new Date(signature.signed_at).toLocaleString()}` : "";
    const stale = !!signature.content_stale;
    const signed = `Signed${signature.signer_name ? ` by ${signature.signer_name}` : ""}${when}`;
    return (
      <UiSurface density="touch" className={BOX}>
        <h3 className="m-0 text-16 font-semibold">Licensee signature</h3>
        {stale ? (
          <p className="m-0 text-alert-fg">{signed}, but the report changed after signing — clear &amp; re-sign before it can be sent.</p>
        ) : (
          <p className="m-0">✓ {signed}</p>
        )}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        <Button variant={stale ? "primary" : "ghost"} className="w-full" onClick={clearSaved} disabled={saving}>Clear &amp; re-sign</Button>
        {confirmDialog}
      </UiSurface>
    );
  }

  return (
    <UiSurface density="touch" className={BOX}>
      <h3 className="m-0 text-16 font-semibold">Licensee signature (required to send the WDO report)</h3>
      <Field id={`wdo-signer-name-${projectId}`} label="Licensee / inspector printed name">
        <Input value={signerName} onChange={(e) => { nameDirtyRef.current = true; setSignerName(e.target.value); }} />
      </Field>
      <Field id={`wdo-signer-id-${projectId}`} label="FDACS ID card number">
        <Input value={signerIdCard} onChange={(e) => { idDirtyRef.current = true; setSignerIdCard(e.target.value); }} />
      </Field>
      <canvas
        ref={canvasRef}
        width={520}
        height={CANVAS_CSS_HEIGHT}
        aria-label="Signature box"
        // White in both themes: the ink is dark and the picture goes on the state form.
        className="box-border w-full cursor-crosshair touch-none rounded-[10px] border border-dashed border-zinc-400"
        style={{ height: CANVAS_CSS_HEIGHT, background: "white" }}
        onMouseDown={startDraw}
        onMouseMove={moveDraw}
        onMouseUp={endDraw}
        onMouseLeave={endDraw}
        onTouchStart={startDraw}
        onTouchMove={moveDraw}
        onTouchEnd={endDraw}
        onTouchCancel={endDraw}
      />
      {problem && <ActionFeedback error>{problem}</ActionFeedback>}
      <p className="m-0 text-ink-secondary">By signing, the licensee certifies they performed this inspection and the findings are accurate.</p>
      <div className="grid grid-cols-2 gap-2 [&>:last-child:nth-child(odd)]:col-span-2">
        {isSigned && <Button variant="ghost" onClick={() => setEditing(false)} disabled={saving}>Cancel</Button>}
        <Button variant="ghost" onClick={() => initCanvas()} disabled={saving}>Clear</Button>
        {!captureRef && <Button onClick={save} disabled={saving || Boolean(waitReason)}>{saving ? "Saving…" : "Save signature"}</Button>}
      </div>
    </UiSurface>
  );
}
