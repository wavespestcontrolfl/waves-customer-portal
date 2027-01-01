// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useOutletContext } from "react-router-dom";
import { Mic, Square, Check, ChevronLeft, ChevronRight } from "lucide-react";
import ActionSlider from "../../components/admin/ActionSlider";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { ActionFeedback, Badge, Button, Card, CardBody, UiSurface, cn, useConfirmDialog } from "../../components/ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { captureTelemetryHeaders } from "../../hooks/serverDictation";
import { formatElapsed } from "../../hooks/useMicMeter";
import { getAdminAuthToken } from "../../lib/adminAuth";
import { TECHNICIAN_HOME } from "../../lib/fieldView";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const SESSION_STORAGE_KEY = "waves_mic_test_session_id";
const FILTERS_ON_CONSTRAINTS = Object.freeze({
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
});
const FILTERS_OFF_CONSTRAINTS = Object.freeze({
  channelCount: 1,
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
});
const PASS_SECTIONS = [
  { key: "filters_on", label: "Filters on" },
  { key: "filters_off", label: "Filters off" },
];
const SPEAKER_SECTIONS = [
  { key: "owner", label: "Adam (25)" },
  { key: "matt", label: "Matt (15)" },
];
const CHANNEL_LABELS = { note: "Visit note", text: "Customer text", office: "Office note" };

function authHeaders(extra = {}) {
  const token = getAdminAuthToken();
  return token ? { Authorization: `Bearer ${token}`, ...extra } : { ...extra };
}

const slotKey = (speaker, pass, lineNumber) => `${speaker}|${pass}|${lineNumber}`;
const uploadSlotKey = (item) => `${item.targetSessionId}|${slotKey(item.targetSpeaker, item.targetPass, item.lineNumber)}`;

function readStoredSessionId() {
  try { return localStorage.getItem(SESSION_STORAGE_KEY) || ""; } catch { return ""; }
}

function writeStoredSessionId(id) {
  try {
    if (id) localStorage.setItem(SESSION_STORAGE_KEY, id);
    else localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch { /* storage blocked */ }
}

function formatFilterSummary(meta) {
  if (!meta) return null;
  const parts = [];
  if (meta.sampleRate) parts.push(`${Math.round(meta.sampleRate / 1000)} kHz`);
  if (typeof meta.echoCancellation === "boolean") parts.push(`EC ${meta.echoCancellation ? "on" : "off"}`);
  if (typeof meta.noiseSuppression === "boolean") parts.push(`NS ${meta.noiseSuppression ? "on" : "off"}`);
  if (typeof meta.autoGainControl === "boolean") parts.push(`AGC ${meta.autoGainControl ? "on" : "off"}`);
  if (meta.audioRoute) parts.push(meta.audioRoute);
  return parts.length ? parts.join(" · ") : null;
}

function buildClipFormData(blob, durationSeconds, { speaker, pass, lineNumber }) {
  const type = (blob.type || "audio/webm").split(";")[0];
  const ext = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : type.includes("wav") ? "wav" : "webm";
  const form = new FormData();
  form.append("audio", blob, `line-${lineNumber}.${ext}`);
  form.append("speaker", speaker);
  form.append("pass", pass);
  form.append("line_number", String(lineNumber));
  if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
    form.append("duration_seconds", String(Number(durationSeconds.toFixed(2))));
  }
  return form;
}

async function postMicTestClip({ sid, blob, durationSeconds, captureMeta, targetSpeaker, targetPass, lineNumber }) {
  try {
    const resp = await fetch(`${API_BASE}/admin/mic-test/sessions/${encodeURIComponent(sid)}/clips`, {
      method: "POST",
      headers: authHeaders(captureTelemetryHeaders(captureMeta)),
      body: buildClipFormData(blob, durationSeconds, { speaker: targetSpeaker, pass: targetPass, lineNumber }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) return { ok: false, error: data.error || `Upload failed (HTTP ${resp.status}).` };
    return { ok: true, clip: data.clip };
  } catch {
    return { ok: false, error: "Upload failed due to a network error." };
  }
}

async function deleteMicTestClip(sid, speaker, pass, lineNumber) {
  try {
    const resp = await fetch(`${API_BASE}/admin/mic-test/sessions/${encodeURIComponent(sid)}/clips/${speaker}/${pass}/${lineNumber}`, { method: "DELETE", headers: authHeaders() });
    if (!resp.ok) return { ok: false, error: `Could not clear line ${lineNumber}.` };
    return { ok: true };
  } catch {
    return { ok: false, error: `Could not clear line ${lineNumber} (network error).` };
  }
}

async function deleteMicTestSession(sid) {
  try {
    const resp = await fetch(`${API_BASE}/admin/mic-test/sessions/${encodeURIComponent(sid)}`, { method: "DELETE", headers: authHeaders() });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) return { ok: false, error: data.error || `Could not delete session (HTTP ${resp.status}).` };
    return { ok: true };
  } catch {
    return { ok: false, error: "Could not delete session due to a network error." };
  }
}

async function fetchMicTestLines() {
  const resp = await fetch(`${API_BASE}/admin/mic-test/lines`, { headers: authHeaders(), cache: "no-store" });
  if (!resp.ok) throw new Error(`Could not load script (HTTP ${resp.status})`);
  const data = await resp.json();
  return { lines: Array.isArray(data.lines) ? data.lines : [], storageConfigured: data.storageConfigured !== false };
}

async function fetchMicTestSessionClips(sid) {
  const resp = await fetch(`${API_BASE}/admin/mic-test/sessions/${encodeURIComponent(sid)}`, { headers: authHeaders(), cache: "no-store" });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `Could not load saved clips (HTTP ${resp.status})`);
  return Array.isArray(data.clips) ? data.clips : [];
}

function isPageBusy(loading, mic, busy) {
  return loading || mic.listening || mic.starting || mic.uploading || busy;
}

function useMicTestSession(role) {
  const [lines, setLines] = useState([]);
  const [storageConfigured, setStorageConfigured] = useState(true);
  const [sessionId, setSessionId] = useState("");
  const [savedClips, setSavedClips] = useState([]);
  const [clipsLoaded, setClipsLoaded] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadSeq, setLoadSeq] = useState(0);

  const createNewSession = useCallback(async () => {
    const resp = await fetch(`${API_BASE}/admin/mic-test/sessions`, { method: "POST", headers: authHeaders() });
    if (!resp.ok) throw new Error(`Could not start session (HTTP ${resp.status})`);
    const data = await resp.json();
    writeStoredSessionId(data.sessionId);
    setSessionId(data.sessionId);
    setSavedClips([]);
    setClipsLoaded(true);
    setLoadError(null);
    return data.sessionId;
  }, []);

  const clearSessionState = useCallback(() => {
    writeStoredSessionId("");
    setSessionId("");
    setSavedClips([]);
    setClipsLoaded(true);
    setLoadError(null);
  }, []);

  const retryLoad = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    setLoadSeq((n) => n + 1);
  }, []);

  useEffect(() => {
    if (role !== "admin") return undefined;
    let active = true;
    (async () => {
      try {
        const meta = await fetchMicTestLines();
        if (!active) return;
        setLines(meta.lines);
        setStorageConfigured(meta.storageConfigured);
        const existing = readStoredSessionId();
        if (!existing) {
          await createNewSession();
          return;
        }
        setSessionId(existing);
        setClipsLoaded(false);
        if (!meta.storageConfigured) return;
        const clips = await fetchMicTestSessionClips(existing);
        if (!active) return;
        setSavedClips(clips);
        setClipsLoaded(true);
        setLoadError(null);
      } catch (err) {
        if (active) {
          setClipsLoaded(false);
          setLoadError(err?.message || "Could not load mic test.");
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [role, loadSeq, createNewSession]);

  return {
    lines, storageConfigured, sessionId, savedClips, setSavedClips, clipsLoaded, loadError, loading,
    sessionReady: Boolean(sessionId) && clipsLoaded, createNewSession, clearSessionState, retryLoad,
  };
}

const METER_WEIGHTS = [0.55, 1, 0.78, 0.45];

function MicLevelBars({ level = 0 }) {
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  return (
    <span className="inline-flex h-4 items-center gap-[2px]" aria-hidden>
      {METER_WEIGHTS.map((w, i) => (
        <span
          key={i}
          className="w-[3px] rounded-full bg-current transition-all duration-75"
          style={{ height: `${Math.round(4 + clamped * w * 12)}px` }}
        />
      ))}
    </span>
  );
}

function MicRecordAction({ mic, storageConfigured, sessionReady, busy, currentSaved }) {
  const idleLabel = mic.uploading ? "Saving clip…" : currentSaved ? "Record line again" : "Record line";
  return (
    <Button
      type="button"
      variant="primary"
      disabled={!mic.supported || !storageConfigured || !sessionReady || busy}
      onClick={mic.toggle}
      data-recording={mic.listening ? "true" : "false"}
      data-testid="mic-test-record-btn"
      className={cn(
        "min-h-[52px] w-full justify-center gap-2 text-[16px] font-medium",
        mic.listening && "waves-dictation-pill--recording",
      )}
    >
      {mic.listening ? (
        <>
          <MicLevelBars level={mic.audioLevel} />
          <Square size={18} aria-hidden />
          <span className="u-nums">Stop & save ({formatElapsed(mic.elapsedSeconds)})</span>
        </>
      ) : (
        <>
          <Mic size={18} aria-hidden />
          <span>{idleLabel}</span>
        </>
      )}
    </Button>
  );
}

function resolveStatusBadge(mic, currentSaved, clipsLoaded) {
  if (!clipsLoaded) return { tone: "warn", label: "Unavailable" };
  if (mic.listening) return { tone: "accent", label: "Recording" };
  if (mic.uploading) return { tone: "neutral", label: "Saving…" };
  return currentSaved ? { tone: "accent", label: "Saved" } : { tone: "neutral", label: "Ready" };
}

function PromptRecordCard({
  loading, currentLine, activeIndex, totalLines, currentSaved, clipsLoaded, mic, storageConfigured, sessionReady, locked, onPrev, onNext, onClearClip,
}) {
  if (loading) {
    return <Card><CardBody><div className="py-8 text-center text-ui-body text-ink-secondary">Loading script…</div></CardBody></Card>;
  }
  if (!currentLine) return null;
  const filterSummary = formatFilterSummary(currentSaved?.captureMeta);
  const status = resolveStatusBadge(mic, currentSaved, clipsLoaded);
  return (
    <Card>
      <CardBody className="grid gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="u-nums text-ui-label text-ink-primary">Line {activeIndex + 1} of {totalLines}</span>
            <Badge tone="neutral">{CHANNEL_LABELS[currentLine.channel] || currentLine.channel}</Badge>
          </div>
          <Badge tone={status.tone} active={mic.listening}>{status.label}</Badge>
        </div>
        <div
          data-testid="mic-test-prompt"
          className="rounded-[12px] border border-[var(--border-subtle)] bg-[var(--surface-hover)] p-4 text-[18px] leading-[1.55] font-medium text-ink-primary md:text-[20px]"
        >
          {currentLine.say}
        </div>
        {filterSummary && (
          <div className="u-nums text-ui-caption text-ink-secondary" data-testid="mic-test-capture-meta">
            Captured: {filterSummary}
          </div>
        )}
        <div className="grid gap-2">
          <MicRecordAction mic={mic} storageConfigured={storageConfigured} sessionReady={sessionReady} busy={locked && !mic.listening} currentSaved={currentSaved} />
          <div className="grid grid-cols-2 gap-2">
            <Button type="button" variant="ghost" disabled={activeIndex <= 0 || locked} onClick={onPrev} className="min-h-[44px] justify-center">
              <ChevronLeft size={18} aria-hidden />
              Back
            </Button>
            <Button type="button" variant="primary" disabled={activeIndex >= totalLines - 1 || locked} onClick={onNext} className="min-h-[44px] justify-center">
              Next line
              <ChevronRight size={18} aria-hidden />
            </Button>
          </div>
          {currentSaved && !locked && (
            <Button type="button" variant="ghost" onClick={onClearClip} className="min-h-[44px] justify-center">
              Clear saved clip
            </Button>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

function LineProgressGrid({ lines, speaker, pass, activeIndex, savedMap, clipsLoaded, disabled, onSelect }) {
  const savedCount = lines.filter((l) => savedMap.has(slotKey(speaker, pass, l.n))).length;
  return (
    <Card>
      <CardBody className="grid gap-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-label text-ink-primary">Lines</span>
          <span className="text-ui-caption u-nums text-ink-secondary">{clipsLoaded ? `${savedCount} / ${lines.length} saved` : "Saved status unavailable"}</span>
        </div>
        <div className="grid grid-cols-5 gap-2 sm:grid-cols-10" role="list" aria-label="Script lines">
          {lines.map((line, idx) => {
            const done = savedMap.has(slotKey(speaker, pass, line.n));
            const active = idx === activeIndex;
            const toneClass = active
              ? "border-[var(--waves-ocean)] bg-[var(--waves-ocean)] text-[var(--surface-page)] font-semibold"
              : done
                ? "border-[var(--waves-ocean)] bg-[var(--surface-hover)] text-ink-primary"
                : "border-[var(--border-subtle)] bg-[var(--surface-card)] text-ink-secondary";
            return (
              <button
                key={line.n}
                type="button"
                disabled={disabled}
                aria-label={`Line ${line.n}${done ? " saved" : ""}`}
                aria-current={active ? "true" : undefined}
                onClick={() => onSelect(idx)}
                className={cn("u-nums u-focus-ring inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[10px] border text-ui-body font-medium transition-colors disabled:opacity-50", toneClass)}
              >
                {line.n}
                {done && <Check size={14} strokeWidth={2.5} aria-hidden />}
              </button>
            );
          })}
        </div>
      </CardBody>
    </Card>
  );
}

function SessionFooterBar({ sessionId, copied, busy, onCopy, onNewSession, onDeleteSession }) {
  return (
    <Card>
      <CardBody className="grid gap-3 md:flex md:items-center md:justify-between">
        <div className="min-w-0">
          <div className="text-ui-caption text-ink-secondary">Session ID</div>
          <div className="u-nums truncate text-ui-body font-medium text-ink-primary" data-testid="mic-test-session-id">
            {sessionId || "Starting…"}
          </div>
        </div>
        <ActionSlider
          label="Session actions"
          className="min-w-0"
          actions={[
            { key: "copy", label: copied ? "Copied" : "Copy", quiet: true, disabled: !sessionId, onClick: onCopy },
            { key: "new", label: "New", "aria-label": "New session", quiet: true, disabled: busy, onClick: onNewSession },
            { key: "delete", label: "Delete", "aria-label": "Delete session", quiet: true, disabled: !sessionId || busy, onClick: onDeleteSession },
          ]}
        />
      </CardBody>
    </Card>
  );
}

function useExclusiveRunner() {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const runExclusive = useCallback(async (fn) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try { await fn(); } finally { busyRef.current = false; setBusy(false); }
  }, []);
  return { busy, busyRef, runExclusive };
}

function useMicTestActions({ sessionId, speaker, pass, currentLine, setSavedClips, setFeedback, setActiveIndex, createNewSession, clearSessionState, confirm }) {
  const [copied, setCopied] = useState(false);
  const [pendingUploads, setPendingUploads] = useState([]);
  const { busy, busyRef, runExclusive } = useExclusiveRunner();
  useEffect(() => { setPendingUploads((prev) => prev.filter((item) => item.targetSessionId === sessionId)); }, [sessionId]);

  const uploadRecordedClip = useCallback(async (payload) => {
    const sid = payload.targetSessionId || sessionId;
    if (!sid) return;
    setFeedback(null);
    const result = await postMicTestClip({ ...payload, sid });
    const entry = { ...payload, targetSessionId: sid, errorMessage: result.error };
    const itemKey = uploadSlotKey(entry);
    if (!result.ok) {
      setPendingUploads((prev) => [...prev.filter((item) => uploadSlotKey(item) !== itemKey), entry]);
      return;
    }
    setPendingUploads((prev) => prev.filter((item) => uploadSlotKey(item) !== itemKey));
    const key = slotKey(payload.targetSpeaker, payload.targetPass, payload.lineNumber);
    setSavedClips((prev) => [...prev.filter((c) => slotKey(c.speaker, c.pass, c.lineNumber) !== key), result.clip]);
    const label = payload.targetPass === "filters_on" ? "Filters on" : "Filters off";
    setFeedback({ tone: "success", message: `Saved line ${payload.lineNumber} (${label}).` });
  }, [sessionId, setFeedback, setSavedClips]);

  const handleClipRecorded = useCallback((blob, durationSeconds, captureMeta) => runExclusive(async () => {
    if (!currentLine || !sessionId) return;
    await uploadRecordedClip({ blob, durationSeconds, captureMeta, targetSpeaker: speaker, targetPass: pass, lineNumber: currentLine.n, targetSessionId: sessionId });
  }), [currentLine, pass, runExclusive, sessionId, speaker, uploadRecordedClip]);

  const handleRetryUpload = useCallback((item) => runExclusive(async () => {
    if (!item || !sessionId || item.targetSessionId !== sessionId) return;
    await uploadRecordedClip(item);
  }), [runExclusive, sessionId, uploadRecordedClip]);

  const handleDiscardUpload = useCallback((item) => {
    if (busyRef.current || !item) return;
    const itemKey = uploadSlotKey(item);
    setPendingUploads((prev) => prev.filter((entry) => uploadSlotKey(entry) !== itemKey));
  }, []);

  const handleClearClip = useCallback(async () => {
    if (!currentLine || !sessionId || busyRef.current) return;
    if (!(await confirm(`Clear the saved recording for line ${currentLine.n}?`, { title: "Clear saved clip", confirmLabel: "Clear clip" }))) return;
    await runExclusive(async () => {
      const res = await deleteMicTestClip(sessionId, speaker, pass, currentLine.n);
      if (!res.ok) { setFeedback({ tone: "error", message: res.error }); return; }
      const key = slotKey(speaker, pass, currentLine.n);
      setSavedClips((prev) => prev.filter((c) => slotKey(c.speaker, c.pass, c.lineNumber) !== key));
      setFeedback({ tone: "success", message: `Cleared line ${currentLine.n}.` });
    });
  }, [confirm, currentLine, pass, runExclusive, sessionId, setFeedback, setSavedClips, speaker]);

  const handleNewSession = useCallback(() => runExclusive(async () => {
    try {
      await createNewSession();
      setActiveIndex(0);
      setFeedback(null);
    } catch (err) { setFeedback({ tone: "error", message: err?.message || "Could not start a new session." }); }
  }), [createNewSession, runExclusive, setActiveIndex, setFeedback]);

  const handleDeleteSession = useCallback(async () => {
    if (!sessionId || busyRef.current) return;
    if (!(await confirm("Delete all saved clips in this mic test session?", { title: "Delete mic test session", confirmLabel: "Delete" }))) return;
    await runExclusive(async () => {
      const del = await deleteMicTestSession(sessionId);
      if (!del.ok) { setFeedback({ tone: "error", message: del.error }); return; }
      clearSessionState();
      setPendingUploads([]);
      setActiveIndex(0);
      try {
        await createNewSession();
        setFeedback({ tone: "success", message: "Deleted old session and started a fresh session." });
      } catch { setFeedback({ tone: "error", message: "Deleted old session, but could not start a new session. Tap New to try again." }); }
    });
  }, [clearSessionState, confirm, createNewSession, runExclusive, sessionId, setActiveIndex, setFeedback]);

  const handleCopySession = useCallback(async () => {
    if (!sessionId || !navigator.clipboard?.writeText) return;
    await navigator.clipboard.writeText(sessionId).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }, [sessionId]);

  return { copied, pendingUploads, busy, handleClipRecorded, handleRetryUpload, handleDiscardUpload, handleClearClip, handleNewSession, handleDeleteSession, handleCopySession };
}

function MicTestAlerts({ storageConfigured, loadError, feedback, failedMessage, pendingUploads, locked, onRetryLoad, onRetryUpload, onDiscardUpload }) {
  return (
    <>
      {!storageConfigured && <ActionFeedback error>Private S3 bucket is not configured on this server; clips cannot be saved.</ActionFeedback>}
      {loadError && <ActionFeedback error onRetry={!locked ? onRetryLoad : undefined}>{loadError}</ActionFeedback>}
      {pendingUploads.map((item) => {
        const passLabel = item.targetPass === "filters_on" ? "Filters on" : "Filters off";
        return (
          <div key={uploadSlotKey(item)} className="grid gap-1">
            <ActionFeedback error onRetry={!locked ? () => onRetryUpload(item) : undefined}>
              Line {item.lineNumber} ({passLabel}): {item.errorMessage}
            </ActionFeedback>
            {!locked && (
              <div>
                <Button type="button" variant="ghost" onClick={() => onDiscardUpload(item)}>
                  Discard unsaved clip
                </Button>
              </div>
            )}
          </div>
        );
      })}
      {feedback && <ActionFeedback error={feedback.tone === "error"}>{feedback.message}</ActionFeedback>}
      {failedMessage && <ActionFeedback error>{failedMessage}</ActionFeedback>}
    </>
  );
}

export default function AdminMicTestPage() {
  const role = useOutletContext()?.user?.role || null;
  const [confirm, confirmDialog] = useConfirmDialog();
  const [speaker, setSpeaker] = useState("owner");
  const [pass, setPass] = useState("filters_on");
  const [activeIndex, setActiveIndex] = useState(0);
  const [feedback, setFeedback] = useState(null);

  const session = useMicTestSession(role);
  const visibleLines = useMemo(() => (speaker === "matt" ? session.lines.filter((l) => l.set === "core") : session.lines), [session.lines, speaker]);
  const currentLine = visibleLines[activeIndex] || null;
  const savedMap = useMemo(() => new Map(session.savedClips.map((c) => [slotKey(c.speaker, c.pass, c.lineNumber), c])), [session.savedClips]);
  const currentSaved = currentLine ? savedMap.get(slotKey(speaker, pass, currentLine.n)) || null : null;

  const actions = useMicTestActions({
    sessionId: session.sessionId, speaker, pass, currentLine, setSavedClips: session.setSavedClips,
    setFeedback, setActiveIndex, createNewSession: session.createNewSession, clearSessionState: session.clearSessionState, confirm,
  });
  const mic = useSpeechDictation(null, { clipHandler: actions.handleClipRecorded, audioConstraints: pass === "filters_off" ? FILTERS_OFF_CONSTRAINTS : FILTERS_ON_CONSTRAINTS, inlineRetry: true });

  if (role && role !== "admin") return <Navigate to={TECHNICIAN_HOME} replace />;

  const locked = isPageBusy(session.loading, mic, actions.busy);
  const switchTab = (setter, val) => { if (!locked) { setter(val); setActiveIndex(0); setFeedback(null); } };
  const selectLine = (idx) => { if (!locked) { setActiveIndex(idx); setFeedback(null); } };

  return (
    <UiSurface density="touch" className="mx-auto max-w-[720px] pb-36">
      <AdminCommandHeader
        title="Mic test" icon={Mic} variant="workspace"
        sections={PASS_SECTIONS} activeKey={pass} onSectionChange={(v) => switchTab(setPass, v)} ariaLabel="Mic filter pass"
        secondarySections={SPEAKER_SECTIONS} secondaryActiveKey={speaker} onSecondaryChange={(v) => switchTab(setSpeaker, v)} secondaryAriaLabel="Reader"
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <MicTestAlerts
          storageConfigured={session.storageConfigured} loadError={session.loadError} feedback={feedback} failedMessage={mic.failedClip?.message}
          pendingUploads={actions.pendingUploads} locked={locked}
          onRetryLoad={session.retryLoad}
          onRetryUpload={(item) => void actions.handleRetryUpload(item)}
          onDiscardUpload={actions.handleDiscardUpload}
        />
        <PromptRecordCard
          loading={session.loading} currentLine={currentLine} activeIndex={activeIndex} totalLines={visibleLines.length}
          currentSaved={currentSaved} clipsLoaded={session.clipsLoaded}
          mic={mic} storageConfigured={session.storageConfigured} sessionReady={session.sessionReady} locked={locked}
          onPrev={() => setActiveIndex((i) => Math.max(0, i - 1))}
          onNext={() => setActiveIndex((i) => Math.min(visibleLines.length - 1, i + 1))}
          onClearClip={() => void actions.handleClearClip()}
        />
        {visibleLines.length > 0 && <LineProgressGrid lines={visibleLines} speaker={speaker} pass={pass} activeIndex={activeIndex} savedMap={savedMap} clipsLoaded={session.clipsLoaded} disabled={locked} onSelect={selectLine} />}
        <SessionFooterBar
          sessionId={session.sessionId} copied={actions.copied} busy={locked}
          onCopy={actions.handleCopySession}
          onNewSession={() => void actions.handleNewSession()}
          onDeleteSession={() => void actions.handleDeleteSession()}
        />
      </div>
      {confirmDialog}
    </UiSurface>
  );
}
