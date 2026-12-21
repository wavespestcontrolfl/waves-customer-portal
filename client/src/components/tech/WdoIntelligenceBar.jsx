// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { adminFetch } from '../../lib/adminFetch';
import { ActionFeedback, Button, UiSurface } from '../ui';
import PhotoPickButton from './PhotoPickButton';

function hasValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

// Only treat http(s) URLs as safe to render as a clickable source link.
function safeHttpUrl(value) {
  const s = String(value || '').trim();
  return /^https?:\/\//i.test(s) ? s : null;
}

function compactFileName(file) {
  if (!file?.name) return 'Selected photo';
  return file.name.length > 34 ? `${file.name.slice(0, 30)}...` : file.name;
}

const SPEC_FIELDS = [
  ['yearBuilt', 'Year built'],
  ['constructionMaterial', 'Construction'],
  ['foundationType', 'Foundation'],
  ['roofType', 'Roof'],
  ['stories', 'Stories'],
  ['squareFootage', 'Living area (sq ft)'],
];

export default function WdoIntelligenceBar({
  projectId,
  customerId,
  scheduledServiceId,
  propertyAddress,
  findings = {},
  onApplySuggestions,
  onApplyProfile,
  onApplyHistory,
  onProfileLoaded,
  onHistoryLoaded,
  initialProfile = null,
  initialHistory = null,
  onEvidencePhotoSelected,
  disabled = false,
}) {
  const [photo, setPhoto] = useState(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [applied, setApplied] = useState(false);
  const [specsApplied, setSpecsApplied] = useState(false);
  const [history, setHistory] = useState(initialHistory);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyApplied, setHistoryApplied] = useState(false);
  const [historyMsg, setHistoryMsg] = useState('');

  // The property/customer context this bar is looking at. Captured when a
  // lookup starts so a slow response for one customer/property can never be
  // applied after the tech switches to another — the WDO report is a legal
  // FDACS-13645 filing, so cross-property data is the harm to prevent.
  const contextKey = `${projectId || ''}|${customerId || ''}|${propertyAddress || ''}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;

  // Loading flags are owned by the LATEST request of each kind, not by the
  // context: a request whose context went stale (e.g. the tech edited the
  // address mid-lookup) must still stop its own spinner — only its RESULT is
  // dropped. Guarding the finally on context (like the result) left
  // analyzing/historyLoading stuck true after an address edit, because the
  // reset effect below deliberately ignores address changes.
  const analyzeSeqRef = useRef(0);
  const historySeqRef = useRef(0);

  // The bar is keyed by customer/project in its parents, so a context switch
  // REMOUNTS it — the old instance's contextRef is frozen at the old context
  // and its stale checks pass vacuously. An unmounted instance must never
  // apply results: applySuggestions/onApplyHistory write into the PARENT's
  // findings (the parent does not remount), so without this guard an in-flight
  // analyze for customer A could land in the modal after switching to B.
  // (Setting `true` in the effect body, not just at init, keeps the ref
  // correct through StrictMode's mount→cleanup→remount cycle.)
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // When the customer/project context changes, wipe any completed lookup so
  // its panels (with their Apply / Replace-fields buttons) can't push the
  // previous property's data into the new context's findings. The property
  // address is intentionally NOT a reset trigger here — applying suggestions
  // can itself rewrite findings.property_address — but in-flight requests are
  // still guarded on the full context (address included) above.
  const resetKey = `${projectId || ''}|${customerId || ''}`;
  useEffect(() => {
    setPhoto(null);
    setAnalyzing(false);
    setResult(null);
    setError('');
    setApplied(false);
    setSpecsApplied(false);
    setHistory(initialHistory);
    setHistoryLoading(false);
    setHistoryApplied(false);
    setHistoryMsg('');
  }, [resetKey]);

  // Profile comes from the latest analyze result, or the cached project profile.
  const profile = result?.propertyProfile || initialProfile || null;
  const specRows = profile
    ? SPEC_FIELDS.map(([key, label]) => [label, profile[key]]).filter(([, v]) => hasValue(v))
    : [];

  function applyProfile() {
    if (!profile || !onApplyProfile) return;
    onApplyProfile(profile);
    setSpecsApplied(true);
  }

  function applyHistory() {
    if (!history || !onApplyHistory) return;
    onApplyHistory(history);
    setHistoryApplied(true);
  }

  async function findHistory(refresh = false) {
    if (disabled || historyLoading) return;
    const address = String(propertyAddress || findings.property_address || '').trim();
    if (!customerId && !address) {
      setError('Pick a customer or enter the property address first.');
      return;
    }
    const startedFor = contextRef.current;
    const seq = ++historySeqRef.current;
    setHistoryLoading(true);
    setError('');
    setHistoryApplied(false);
    setHistoryMsg('');
    try {
      const res = await adminFetch('/admin/projects/wdo-history', {
        method: 'POST',
        body: {
          ...(projectId ? { project_id: projectId } : {}),
          ...(customerId ? { customer_id: customerId } : {}),
          ...(scheduledServiceId ? { scheduled_service_id: scheduledServiceId } : {}),
          ...(address ? { property_address: address } : {}),
          ...(refresh ? { refresh: true } : {}),
        },
      });
      const data = await res.json();
      // Stale response: the bar was remounted (context switch) or the tech
      // changed customer/property since this lookup started — drop it instead
      // of showing another property's history.
      if (!mountedRef.current || contextRef.current !== startedFor) return;
      if (!res.ok) throw new Error(data?.error || 'WDO history lookup failed');
      setHistory(data.history || null);
      if (data.history) onHistoryLoaded?.(data.history);
      if (!data.history) setHistoryMsg(data.message || 'No prior treatment or permit history found — verify on site.');
    } catch (e) {
      if (!mountedRef.current || contextRef.current !== startedFor) return;
      setError(e.message || 'WDO history lookup failed');
    } finally {
      // Latest-request guard, NOT a context guard: a newer lookup owns the
      // spinner; a stale-context response still ends its own.
      if (mountedRef.current && historySeqRef.current === seq) setHistoryLoading(false);
    }
  }

  const historyRows = history
    ? [
      ['Previous treatment', history.previousTreatment && history.previousTreatment !== 'unknown' ? history.previousTreatment.toUpperCase() : 'Unknown'],
      ['Notes', history.treatmentNotes],
      ['Fumigation', history.fumigation
        ? [history.fumigation.fumigant, history.fumigation.date, history.fumigation.company].filter(Boolean).join(' · ')
        : ''],
      ['Re-roof permit', history.roofPermitYear ? String(history.roofPermitYear) : ''],
      ['Permits found', history.permits?.length ? String(history.permits.length) : ''],
    ].filter(([, v]) => hasValue(v))
    : [];

  function pickPhoto([file]) {
    setPhoto(file);
    setApplied(false);
    onEvidencePhotoSelected?.(file);
  }

  function applySuggestions(overwrite = false, source = result) {
    if (!source?.suggestedFindings || !onApplySuggestions) return;
    onApplySuggestions(source.suggestedFindings, { overwrite });
    setApplied(true);
  }

  async function analyze() {
    if (disabled || analyzing) return;
    const address = String(propertyAddress || findings.property_address || '').trim();
    if (!customerId && !address) {
      setError('Pick a customer or enter the property address first.');
      return;
    }

    const startedFor = contextRef.current;
    const seq = ++analyzeSeqRef.current;
    setAnalyzing(true);
    setError('');
    setApplied(false);
    try {
      const fd = new FormData();
      if (projectId) fd.append('project_id', projectId);
      if (customerId) fd.append('customer_id', customerId);
      if (scheduledServiceId) fd.append('scheduled_service_id', scheduledServiceId);
      if (address) fd.append('property_address', address);
      fd.append('findings', JSON.stringify(findings || {}));
      if (photo) fd.append('previous_treatment_photo', photo);

      const res = await adminFetch('/admin/projects/wdo-intelligence', {
        method: 'POST',
        body: fd,
        headers: {},
      });
      const data = await res.json();
      // Stale response: the bar was remounted (context switch) or the tech
      // changed customer/property since this analysis started — never
      // auto-apply another property's suggestions (applySuggestions writes
      // into the PARENT's findings, which survive this instance).
      if (!mountedRef.current || contextRef.current !== startedFor) return;
      if (!res.ok) throw new Error(data?.error || 'WDO intelligence failed');
      setResult(data);
      if (data?.propertyProfile) onProfileLoaded?.(data.propertyProfile);
      if (data?.suggestedFindings) applySuggestions(false, data);
    } catch (e) {
      if (!mountedRef.current || contextRef.current !== startedFor) return;
      setError(e.message || 'WDO intelligence failed');
    } finally {
      // Latest-request guard, NOT a context guard: a newer analyze owns the
      // spinner; a stale-context response still ends its own.
      if (mountedRef.current && analyzeSeqRef.current === seq) setAnalyzing(false);
    }
  }

  const suggestedCount = result?.suggestedFindings
    ? Object.values(result.suggestedFindings).filter(hasValue).length
    : 0;

  return (
    <UiSurface density="touch" className="grid min-w-0 gap-3 rounded-[14px] border border-solid border-zinc-200 p-3 text-14">
      <h3 className="m-0 text-16 font-semibold">WDO Intelligence</h3>
      <div role="group" aria-label="WDO report actions" className="u-mobile-slider u-scroll-strip flex min-w-0 gap-2 whitespace-nowrap">
        <Button className="shrink-0" onClick={analyze} disabled={disabled || analyzing}>{analyzing ? 'Analyzing...' : 'Analyze'}</Button>
        <PhotoPickButton className="shrink-0" label="Take prior treatment photo" camera disabled={disabled || analyzing} onPick={pickPhoto} />
        <PhotoPickButton className="shrink-0" label="Choose prior treatment photo" disabled={disabled || analyzing} onPick={pickPhoto} />
        <Button className="shrink-0" onClick={() => findHistory(Boolean(history))} disabled={disabled || historyLoading}>
          {historyLoading ? 'Searching…' : (history ? 'Refresh history' : 'Treatment history')}
        </Button>
        {result && suggestedCount > 0 && (
          <Button className="shrink-0" onClick={() => applySuggestions(true)} disabled={disabled || analyzing}>Replace fields</Button>
        )}
      </div>

      {photo && <span className="text-ink-secondary">{compactFileName(photo)}</span>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {applied && <ActionFeedback>Suggestions applied to blank WDO fields.</ActionFeedback>}
      {result?.propertySummary && <p className="m-0">{result.propertySummary}</p>}
      {result?.reviewNotes?.map((note, idx) => <p key={`${note}-${idx}`} className="m-0 text-ink-secondary">{note}</p>)}

      {specRows.length > 0 && (
        <LookupResult
          title="Property specs"
          rows={specRows}
          confidence={profile.confidence}
          sourceUrl={profile.sourceUrl}
          caution="Auto-pulled — verify on site."
          applyLabel="Apply to report"
          onApply={onApplyProfile && applyProfile}
          appliedText={specsApplied && 'Specs applied to the report fields.'}
          disabled={disabled}
        />
      )}
      {historyMsg && !history && <ActionFeedback>{historyMsg}</ActionFeedback>}
      {historyRows.length > 0 && (
        <LookupResult
          title="Treatment history (Section 4)"
          rows={historyRows}
          confidence={history.confidence}
          sourceUrl={history.sources?.[0]}
          caution="Auto-pulled — verify on site before filing."
          applyLabel="Apply to Section 4"
          onApply={onApplyHistory && applyHistory}
          appliedText={historyApplied && 'Applied to Section 4 fields.'}
          disabled={disabled}
        />
      )}
    </UiSurface>
  );
}

// What a lookup found, where it came from, and the one button that copies it into the report.
function LookupResult({ title, rows, confidence, sourceUrl, caution, applyLabel, onApply, appliedText, disabled }) {
  const source = safeHttpUrl(sourceUrl);
  return (
    <div className="grid gap-2 border-0 border-t border-solid border-zinc-200 pt-3">
      <p className="m-0 font-semibold">{title}</p>
      {rows.map(([label, value]) => (
        <p key={label} className="m-0"><span className="text-ink-secondary">{label}: </span>{String(value)}</p>
      ))}
      <p className="m-0 text-ink-secondary">
        {confidence && `Confidence: ${confidence} · `}
        {source && <><a href={source} target="_blank" rel="noreferrer" className="-my-3 inline-block py-3 text-ink-secondary">source</a>{' · '}</>}
        {caution}
      </p>
      {onApply && <Button className="w-full" onClick={onApply} disabled={disabled}>{applyLabel}</Button>}
      {appliedText && <ActionFeedback>{appliedText}</ActionFeedback>}
    </div>
  );
}
