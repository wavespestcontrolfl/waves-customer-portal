// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  BarRow, CHART_ALERT, CHART_GRID, CHART_INK, CHART_PRIMARY, CHART_PRIOR, CHART_SUCCESS, CHART_TICK, CHART_WARN, ChartCard, EmptyState,
} from "./chartPrimitives";
import AskBarTools from "../admin/AskBarTools";
import DictationButton from "../tech/DictationButton";
import { WavesFace } from "../WavesIcons";
import { useAutoGrowTextarea } from "../../hooks/useAutoGrowTextarea";
import useDictationPending from "../../hooks/dictationPending";
import { adminFetch } from "../../utils/admin-fetch";
import {
  ActionFeedback,
  Button,
  Card,
  CardBody,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  useConfirmDialog,
} from "../ui";

const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = ["image/png", "image/jpeg", "image/webp", "image/gif"];
// FileReader → { data: base64 (no data: prefix), mimeType, name, preview: dataURL }
const readImage = (file) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result || "");
      resolve({ data: url.split(",")[1] || "", mimeType: file.type, name: file.name, preview: url });
    };
    r.onerror = reject;
    r.readAsDataURL(file);
  });

// Self-contained AI chart builder + pinned widgets. Gated behind the
// `dashboard-ai-charts` feature flag by the caller. The model only proposes SQL;
// the server runs everything through the read-only sandbox.

// Numeric coercion that keeps SQL NULLs as NaN (Number(null)===0 would otherwise
// turn a NULL bucket into a floor point). A real 0 stays a finite 0.
const num = (v) => (typeof v === "boolean" || v == null || v === "" ? NaN : Number(v));

// Format a value per the spec's yFormat so axes/labels read right (currency,
// percent — fraction×100, count, hours, rating, or plain number).
const fmtVal = (v, fmt = "number") => {
  const n = num(v);
  if (!Number.isFinite(n)) return v == null || v === "" ? "—" : String(v);
  switch (fmt) {
    case "currency":
      return n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: Math.abs(n) >= 1000 ? 0 : 2 });
    case "percent":
      return `${(n * 100).toLocaleString(undefined, { maximumFractionDigits: 1 })}%`;
    case "hours":
      return `${n.toLocaleString(undefined, { maximumFractionDigits: 1 })}h`;
    case "rating":
      return `${n.toLocaleString(undefined, { maximumFractionDigits: 1 })}★`;
    case "count":
      return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
    default:
      return Math.abs(n) >= 1000
        ? n.toLocaleString(undefined, { maximumFractionDigits: 0 })
        : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  }
};

// One theme colour per series of a multi-series chart (a single series is CHART_PRIMARY).
const SERIES_SHADES = [
  CHART_PRIMARY, CHART_WARN, CHART_SUCCESS, CHART_PRIOR, CHART_INK, `color-mix(in srgb, ${CHART_PRIMARY} 45%, ${CHART_ALERT})`,
];
const shade = (i) => SERIES_SHADES[i % SERIES_SHADES.length];

// Legend for multi-series charts — a swatch + the column alias per series.
function Legend({ keys }) {
  return (
    <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-14 text-ink-secondary">
      {keys.map((k, i) => (
        <span key={k} className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-full" style={{ background: shade(i) }} />
          {k}
        </span>
      ))}
    </div>
  );
}

// Renders an AI chart spec + result rows.
function AiChart({ chartType, title, spec, rows, fields }) {
  if (!rows || rows.length === 0) return <EmptyState>No rows returned</EmptyState>;
  const cols = fields && fields.length ? fields : Object.keys(rows[0]);
  const xKey = spec?.x && cols.includes(spec.x) ? spec.x : cols[0];
  const yKey = (spec?.y || []).find((k) => cols.includes(k)) || cols.find((c) => c !== xKey) || cols[0];
  const fmt = spec?.yFormat || "number";
  const yCols = new Set((spec?.y || []).filter((k) => cols.includes(k)));

  if (chartType === "kpi") {
    const v = rows[0][yKey] ?? rows[0][cols[0]];
    return (
      <div className="py-4">
        <div className="text-28 font-medium u-nums text-zinc-900">{fmtVal(v, fmt)}</div>
        {spec?.explanation && <div className="mt-1 text-14 text-ink-secondary">{spec.explanation}</div>}
      </div>
    );
  }

  if (chartType === "table") {
    return (
      <Table layout="records" aria-label={title}>
          <THead>
            <TR>{cols.map((c) => <TH key={c}>{c}</TH>)}</TR>
          </THead>
          <TBody>
            {rows.slice(0, 50).map((r, i) => (
              <TR key={i}>
                {cols.map((c) => <TD key={c} nums data-label={c}>{yCols.has(c) || typeof r[c] === "number" ? fmtVal(r[c], yCols.has(c) ? fmt : "number") : String(r[c] ?? "—")}</TD>)}
              </TR>
            ))}
          </TBody>
      </Table>
    );
  }

  if (chartType === "line") {
    // One polyline per y column (multi-series); single series keeps CHART_PRIMARY.
    const yKeys = [...yCols].length ? [...yCols] : [yKey];
    const series = yKeys.map((k) => rows.map((r) => num(r[k])));
    const allVals = series.flat().filter((n) => Number.isFinite(n));
    // A line needs ≥2 x-positions that carry data. Count x-positions where SOME
    // series is finite — a single bucket (even multi-series) falls back to bars
    // rather than drawing invisible one-point polylines.
    const finiteX = rows.filter((_, i) => series.some((s) => Number.isFinite(s[i]))).length;
    if (finiteX < 2) return <AiChart chartType="bar" spec={spec} rows={rows} fields={fields} />;
    const max = Math.max(...allVals), min = Math.min(...allVals, 0);
    const W = 600, H = 180, padR = 8, padT = 10, padB = 22;
    const span = max - min || 1;
    const n = rows.length;
    const ticks = [max, (max + min) / 2, min];
    // Reserve the left gutter for the widest tick label: currency values such
    // as "$100,000" run ~8.5px per character at 14px, and a fixed 56px gutter
    // sized for the old 10px font clipped them off the viewBox.
    const tickLabels = ticks.map((t) => fmtVal(t, fmt));
    const padL = Math.max(56, 12 + Math.ceil(8.5 * Math.max(...tickLabels.map((l) => l.length))));
    const xAt = (i) => padL + (n > 1 ? i / (n - 1) : 0.5) * (W - padL - padR);
    const yAt = (v) => padT + (1 - (v - min) / span) * (H - padT - padB);
    const xIdx = n > 2 ? [0, Math.floor((n - 1) / 2), n - 1] : [0, n - 1];
    // Split each series into contiguous runs of finite points, so a NULL bucket
    // (e.g. a NULLIF rate with no leads that month) reads as a GAP — not a drop
    // to the floor. Isolated finite points render as a dot rather than vanishing.
    const segmentsOf = (s) => {
      const segs = []; let cur = [];
      s.forEach((v, i) => {
        if (Number.isFinite(v)) cur.push([xAt(i), yAt(v)]);
        else if (cur.length) { segs.push(cur); cur = []; }
      });
      if (cur.length) segs.push(cur);
      return segs;
    };
    return (
      <div className="overflow-x-auto">
        {yKeys.length > 1 && <Legend keys={yKeys} />}
        <svg role="img" aria-label={title} viewBox={`0 0 ${W} ${H}`} className="w-full" style={{ maxHeight: H }}>
          {ticks.map((t, i) => (
            <g key={`t${i}`}>
              <line x1={padL} x2={W - padR} y1={yAt(t)} y2={yAt(t)} stroke={CHART_GRID} strokeWidth="1" />
              <text x={padL - 6} y={yAt(t) + 3} textAnchor="end" fontSize="14" fill={CHART_TICK}>{tickLabels[i]}</text>
            </g>
          ))}
          {series.map((s, si) => {
            const color = yKeys.length > 1 ? shade(si) : CHART_PRIMARY;
            return segmentsOf(s).map((seg, gi) => (
              seg.length > 1
                ? <polyline key={`s${si}-${gi}`} points={seg.map((p) => p.join(",")).join(" ")} fill="none" stroke={color} strokeWidth="2" />
                : <circle key={`s${si}-${gi}`} cx={seg[0][0]} cy={seg[0][1]} r="2.5" fill={color} />
            ));
          })}
          {xIdx.map((idx, j) => (
            <text key={`x${j}`} x={xAt(idx)} y={H - 6} textAnchor={j === 0 ? "start" : j === xIdx.length - 1 ? "end" : "middle"} fontSize="14" fill={CHART_TICK}>{String(rows[idx][xKey] ?? "")}</text>
          ))}
        </svg>
      </div>
    );
  }

  // bar (and donut → rendered as a share/bar breakdown).
  // Scale by absolute magnitude so negative metrics (net change, churn deltas)
  // get a valid, proportional width; the signed value stays in the label.
  // NULL buckets (num → NaN) render as "—" with no bar — never a false zero —
  // while a genuine 0 shows a zero-width bar labelled 0.
  const barKeys = [...yCols].length ? [...yCols] : [yKey];
  const cats = rows.slice(0, 12);
  const absMax = Math.max(...cats.flatMap((r) => barKeys.map((k) => num(r[k]))).filter(Number.isFinite).map(Math.abs), 1);

  if (barKeys.length <= 1) {
    return (
      <ul className="m-0 list-none space-y-3 p-0">
        {cats.map((r, i) => {
          const value = num(r[yKey]);
          const missing = !Number.isFinite(value);
          return (
            <BarRow
              as="li"
              key={i}
              label={String(r[xKey] ?? "—")}
              value={missing ? "—" : fmtVal(value, fmt)}
              share={missing ? 0 : (Math.abs(value) / absMax) * 100}
              color={value < 0 ? CHART_PRIOR : CHART_PRIMARY}
            />
          );
        })}
      </ul>
    );
  }

  // Multi-series → grouped bars per category, one sub-bar per series.
  return (
    <div>
      <Legend keys={barKeys} />
      <ul className="m-0 list-none space-y-3 p-0 text-14">
        {cats.map((r, i) => (
          <li key={i}>
            <div className="mb-1 truncate text-ink-secondary">{String(r[xKey] ?? "—")}</div>
            {barKeys.map((k, ki) => {
              const v = num(r[k]);
              const missing = !Number.isFinite(v);
              return (
                <div key={k} className="flex items-center gap-2 mb-1">
                  <div className="waves-progress-track h-2 flex-1 overflow-hidden">
                    {!missing && <div className="h-full" style={{ width: `${Math.min(100, (Math.abs(v) / absMax) * 100)}%`, background: shade(ki), opacity: v < 0 ? 0.5 : 1 }} />}
                  </div>
                  <span className="min-w-14 text-right u-nums text-zinc-900">{missing ? "—" : fmtVal(v, fmt)}</span>
                </div>
              );
            })}
          </li>
        ))}
      </ul>
    </div>
  );
}

// `active` is false while the mobile dashboard shows another section: the
// panel stays mounted (hidden) so a prompt, a preview or a request in flight
// survives the switch. The mic unmounts meanwhile — the dictation hook's
// unmount cleanup stops a running recording or live session and drops its
// clip, as the old panel unmount did — so nothing records unseen.
export default function AiChartsPanel({ active = true }) {
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null); // { spec, rows, fields }
  const [error, setError] = useState(null);
  const [widgets, setWidgets] = useState([]);
  // "loading" until the list first answers. "failed" keeps any charts already
  // on screen and says the list could not load, so an outage never reads as
  // "no pinned charts".
  const [widgetsStatus, setWidgetsStatus] = useState("loading");
  const [pinning, setPinning] = useState(false);
  // The chart an unpin is deleting, and the last unpin the server refused.
  const [unpinningId, setUnpinningId] = useState(null);
  const [unpinFailure, setUnpinFailure] = useState(null); // { id, message }
  const [confirm, confirmDialog] = useConfirmDialog();
  const [images, setImages] = useState([]); // [{ data, mimeType, name, preview }]
  const promptRef = useRef(null);
  useAutoGrowTextarea(promptRef, prompt, 148);

  const addImages = async (fileList) => {
    const remaining = MAX_IMAGES - images.length;
    if (remaining <= 0) return;
    // Cap to the open slots BEFORE reading, so a big shift-select can't read
    // many ×5MB files just to drop all but a few.
    const files = Array.from(fileList || [])
      .filter((f) => ALLOWED_IMAGE_MIME.includes(f.type) && f.size <= MAX_IMAGE_BYTES)
      .slice(0, remaining);
    if (!files.length) return;
    const read = await Promise.all(files.map(readImage));
    setImages((prev) => [...prev, ...read].slice(0, MAX_IMAGES));
  };
  const removeImage = (i) => setImages((prev) => prev.filter((_, idx) => idx !== i));

  const loadWidgets = useCallback(async () => {
    try {
      const data = await adminFetch("/admin/dashboard/widgets");
      if (!Array.isArray(data?.widgets)) throw new Error("Pinned charts response is malformed.");
      setWidgets(data.widgets);
      setWidgetsStatus("ready");
    } catch (e) {
      console.error("[ai-charts] load widgets", e);
      setWidgetsStatus("failed");
    }
  }, []);

  useEffect(() => { loadWidgets(); }, [loadWidgets]);

  // A mic still recording or transcribing: its words are on the way (server dictation).
  const dictationPending = useDictationPending();
  const onGenerate = async () => {
    const p = prompt.trim();
    if ((!p && !images.length) || busy || pinning || dictationPending) return; // a pin clears the preview when it lands
    setBusy(true); setError(null); setPreview(null);
    try {
      const data = await adminFetch("/admin/dashboard/ai-chart/preview", {
        method: "POST",
        body: JSON.stringify({ prompt: p, images: images.map((im) => ({ data: im.data, mimeType: im.mimeType })) }),
      });
      setPreview(data);
    } catch (e) {
      setError(e.status === 429 ? "Too many chart requests. Try again later." : e.message);
    } finally {
      setBusy(false);
    }
  };

  const onPin = async () => {
    if (!preview?.spec || pinning) return;
    setPinning(true);
    try {
      await adminFetch("/admin/dashboard/widgets", {
        method: "POST",
        body: JSON.stringify({ title: preview.spec.title, prompt: prompt.trim(), sql: preview.spec.sql, chartSpec: preview.spec }),
      });
      setPreview(null); setPrompt(""); setImages([]);
      // Until the list comes back with the new chart, say so — not "No pinned
      // charts yet" on a list that was empty before the pin.
      setWidgetsStatus("loading");
      await loadWidgets();
    } catch (e) {
      setError(e.message);
    } finally {
      setPinning(false);
    }
  };

  const onUnpin = async (id) => {
    if (unpinningId) return;
    setUnpinningId(id);
    setUnpinFailure(null);
    try {
      await adminFetch(`/admin/dashboard/widgets/${id}`, { method: "DELETE" });
      setWidgets((w) => w.filter((x) => x.id !== id));
    } catch (e) {
      // The chart stays until the server confirms the delete.
      setUnpinFailure({ id, message: e.message });
    } finally {
      setUnpinningId(null);
    }
  };

  const emptyText = { ready: "No pinned charts yet — describe one above.", loading: "Loading pinned charts…" }[widgetsStatus];

  return (
    <ChartCard title="Ask for a chart">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="ask-bar !mx-0 !mb-0 md:!w-auto md:flex-1">
          <div className="ask-bar__line">
            <WavesFace className="ask-bar__face" />
            <textarea data-own-mic="true" ref={promptRef} rows={1}
              className="ask-bar__input"
              aria-label="Describe a metric"
              placeholder="Describe a metric"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onGenerate(); } }}
            />
            <AskBarTools shown attaching={images.length >= MAX_IMAGES} addAttachments={addImages}
              accept={ALLOWED_IMAGE_MIME.join(",")} addLabel="Attach a reference image">
              {active && (
                <DictationButton size={38} title="Tap to talk"
                  onAppend={(t) => setPrompt((p) => (p ? `${p} ${t}` : t))} />
              )}
            </AskBarTools>
          </div>
        </div>
        <Button
          onClick={onGenerate}
          loading={busy}
          disabled={(!prompt.trim() && !images.length) || pinning || dictationPending}
          className="flex-1 md:flex-none"
        >
          {busy ? "Building…" : "Generate"}
        </Button>
      </div>
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-3">
          {images.map((im, i) => (
            <div key={i} className="relative">
              <img src={im.preview} alt={im.name} className="h-14 w-14 rounded-[8px] border border-solid border-[var(--border-default)] object-cover" />
              {/* The 44px hit target stays for touch, but only a small badge is
                  painted so the thumbnail underneath remains inspectable. */}
              <Button
                type="button"
                onClick={() => removeImage(i)}
                aria-label={`Remove ${im.name}`}
                variant="ghost"
                className="ui-icon-action absolute -right-4 -top-4 min-h-11 w-11 p-0"
              >
                <span className="flex h-5 w-5 items-center justify-center rounded-full border border-solid border-[var(--border-strong)] bg-[var(--surface-primary)] text-zinc-900" aria-hidden>
                  <X size={12} />
                </span>
              </Button>
            </div>
          ))}
        </div>
      )}

      {error && <ActionFeedback error className="mb-3">{error}</ActionFeedback>}

      {preview && (
        <Card className="mb-4">
          <CardBody>
          <div className="mb-3 text-14 font-medium text-zinc-900">{preview.spec.title}</div>
          <AiChart chartType={preview.spec.chartType} title={preview.spec.title} spec={preview.spec} rows={preview.rows} fields={preview.fields} />
          <div className="mt-4 grid grid-cols-2 gap-2">
            <Button onClick={() => setPreview(null)} variant="ghost" className="w-full">Discard</Button>
            <Button onClick={onPin} loading={pinning} className="w-full">{pinning ? "Pinning…" : "Pin"}</Button>
          </div>
          </CardBody>
        </Card>
      )}

      {widgetsStatus === "failed" && (
        <ActionFeedback error onRetry={loadWidgets} className="mb-3">
          {widgets.length
            ? "Pinned charts could not be refreshed. Showing the last loaded charts."
            : "Pinned charts could not be loaded."}
        </ActionFeedback>
      )}

      {widgets.length === 0 && !preview ? (
        emptyText && <EmptyState>{emptyText}</EmptyState>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {widgets.map((w) => (
            <Card key={w.id}>
              <CardBody>
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="min-w-0 truncate text-14 font-medium text-zinc-900">{w.title}</div>
                <Button
                  onClick={async () => { if (await confirm(`Unpin "${w.title}"?`, { confirmLabel: "Unpin chart" })) onUnpin(w.id); }}
                  disabled={unpinningId != null}
                  aria-busy={unpinningId === w.id || undefined}
                  variant="ghost"
                  className="shrink-0"
                >
                  Unpin
                </Button>
              </div>
              {unpinFailure?.id === w.id && (
                <ActionFeedback error onRetry={() => onUnpin(w.id)} className="mb-3">
                  Could not unpin this chart — {unpinFailure.message}
                </ActionFeedback>
              )}
              {w.error
                ? <EmptyState>{w.error}</EmptyState>
                : <AiChart chartType={w.chartSpec?.chartType} title={w.title} spec={w.chartSpec} rows={w.rows} fields={w.fields} />}
              </CardBody>
            </Card>
          ))}
        </div>
      )}
      {confirmDialog}
    </ChartCard>
  );
}
