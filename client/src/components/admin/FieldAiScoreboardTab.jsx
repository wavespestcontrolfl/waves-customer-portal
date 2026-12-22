// admin-ui-standard: v1
import { useCallback, useEffect, useState } from 'react';
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle } from '../ui';
import { CompactStatSummary } from './CompactStatSummary';
import { formatETDateOnly } from '../../lib/timezone';

const GRASS_CHOICES = [
  { key: 'st_augustine', label: 'St. Augustine' },
  { key: 'zoysia', label: 'Zoysia' },
  { key: 'bermuda', label: 'Bermuda' },
  { key: 'bahia', label: 'Bahia' },
  { key: 'mixed', label: 'Mixed' },
];
const GRASS_LABELS = Object.fromEntries(GRASS_CHOICES.map((g) => [g.key, g.label]));
// Where the grass type on file came from. A source not listed here shows no note.
const GRASS_SOURCES = { estimate: 'from the estimate', photo_ai: 'from a photo', staff: 'set by staff', admin: 'set by staff' };
// A text link a finger can hit: 44 px tall.
const TEXT_LINK = 'inline-flex min-h-11 items-center text-ui-body font-medium text-ink-primary underline';
// Five answers on a phone: two on the first row, three on the second, both rows full width. One row from 1024 px.
const GRASS_ANSWERS = 'grid grid-cols-6 gap-2 [&>*:nth-child(-n+2)]:col-span-3 [&>*:nth-child(n+3)]:col-span-2 lg:flex lg:shrink-0';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const authHeaders = (token) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

function scheduleVisitHref(serviceId, serviceDate) {
  const params = new URLSearchParams();
  if (serviceDate) params.set('date', serviceDate);
  params.set('appointment', serviceId);
  return `/admin/schedule?${params.toString()}`;
}

function FlagPhotoCard({ photo, onClose }) {
  if (!photo) return null;
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle>Field flag photo · {photo.label}</CardTitle>
        <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
      </CardHeader>
      <CardBody className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <img src={photo.url} alt={photo.label} className="max-h-64 rounded-lg border-hairline border-zinc-200 object-contain" />
        <div className="space-y-2 text-ui-body">
          {photo.note && <p className="text-ink-primary">{photo.note}</p>}
          {photo.serviceId && (
            <a className={TEXT_LINK} href={scheduleVisitHref(photo.serviceId, photo.serviceDate)}>Open flagged visit</a>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

function techStopItem(board) {
  const tech = board.targetTechnician;
  if (!tech) return { label: 'Technician paid stops (this week)', value: 'Unavailable', sub: 'No active field technician configured' };
  const paid = board.mattPaidStopsThisWeek ?? 0;
  const target = board.mattTargetStopsPerWeek ?? 48;
  return { label: `${tech.name} paid stops (this week)`, value: `${paid} / ${target}` };
}

function ScoreboardGrid({ board }) {
  const cu = board.closeUp || {};
  const total = cu.totalVisits ?? 0;
  const rate = cu.ratePct ?? 0;
  const target = cu.targetPct ?? 70;
  const unmeasured = cu.unmeasuredVisits > 0 ? ` (${cu.unmeasuredVisits} with no zoom data)` : '';
  const callbacks = board.freeLawnCallbacks90d ?? 0;
  return (
    <CompactStatSummary columns={4} ariaLabel="Field AI scoreboard" items={[
      { label: 'Usable close-ups (30 days)', value: `${rate}%`, sub: `${cu.usableVisits ?? 0} of ${total} lawn stops verified${unmeasured} · target ${target}% or more`, alert: total > 0 && rate < target },
      { label: 'Free lawn callbacks (90 days)', value: callbacks, alert: callbacks >= 6 },
      { label: 'Tree & Shrub logged (90 days)', value: `${board.treeShrubLogged90d ?? 0} / ${board.treeShrubTotal90d ?? 0}`, sub: 'Completed stops with products logged' },
      techStopItem(board),
    ]} />
  );
}

function currentGrass(lawn) {
  const grass = GRASS_LABELS[lawn.currentGrass] || lawn.currentGrass;
  if (!grass) return 'No grass type on file';
  const source = GRASS_SOURCES[lawn.grassSource];
  return source ? `Current: ${grass} (${source})` : `Current: ${grass}`;
}

function EveningSpotCheckCard({ check, asOfDate }) {
  if (!check?.active) return null;
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle>Evening spot-check (through {formatETDateOnly(check.endsOn)})</CardTitle>
        <Badge className="shrink-0 whitespace-nowrap">{check.stops.length} flagged today</Badge>
      </CardHeader>
      <CardBody>
        {check.stops.length === 0 ? (
          <p className="text-ui-body text-ink-secondary">No curative sprays or skipped lawn photos on non-admin routes for {formatETDateOnly(asOfDate)}.</p>
        ) : (
          <div className="divide-y divide-zinc-200">
            {check.stops.map((s) => (
              <div key={s.serviceId} className="flex flex-col py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                <div className="min-w-0">
                  <p className="break-words text-ui-body font-medium text-ink-primary">{s.customerName} · {s.serviceType}</p>
                  <p className="text-ui-body text-ink-secondary">{s.techName} · {s.reasons.join(' · ')}</p>
                </div>
                <a className={`${TEXT_LINK} shrink-0`} href={scheduleVisitHref(s.serviceId, asOfDate)}>Review stop</a>
              </div>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function GrassLockCard({ grass, savingId, onConfirm, onRefresh }) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle>Confirm active lawn grass types ({grass.unconfirmedCount} of {grass.totalActiveLawns} left)</CardTitle>
        <Button type="button" onClick={onRefresh}>Refresh</Button>
      </CardHeader>
      <CardBody>
        {grass.lawns.length === 0 ? (
          <p className="text-ui-body text-ink-secondary">All active recurring lawns have owner-confirmed grass types.</p>
        ) : (
          <div className="divide-y divide-zinc-200">
            {grass.lawns.map((lawn) => (
              <div key={lawn.customerId} className="flex flex-col gap-2.5 py-3 xl:flex-row xl:items-center xl:justify-between">
                <div className="flex min-w-0 items-center gap-3">
                  {lawn.latestPhotoUrl
                    ? <img src={lawn.latestPhotoUrl} alt={lawn.customerName} className="h-14 w-14 shrink-0 rounded-lg border-hairline border-zinc-200 object-cover" />
                    : <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border-hairline border-zinc-200 bg-zinc-50 text-center text-ui-caption leading-tight text-ink-secondary">No photo</div>}
                  <div className="min-w-0">
                    <p className="break-words text-ui-body font-medium text-ink-primary">{lawn.customerName}</p>
                    <p className="break-words text-ui-body text-ink-secondary">{lawn.address || 'No address'}</p>
                    <p className="text-ui-body text-ink-secondary">{currentGrass(lawn)}</p>
                  </div>
                </div>
                <div className={GRASS_ANSWERS}>
                  {GRASS_CHOICES.map((g) => (
                    <Button key={g.key} type="button" aria-pressed={lawn.currentGrass === g.key} disabled={savingId === lawn.customerId} onClick={() => onConfirm(lawn.customerId, g.key, lawn.confirmedAsOf ?? null)}>{g.label}</Button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

export default function FieldAiScoreboardTab({ token }) {
  const [board, setBoard] = useState(null);
  const [grass, setGrass] = useState(null);
  const [flagPhoto, setFlagPhoto] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [savingId, setSavingId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(''); setError('');
    try {
      const [bRes, gRes] = await Promise.all([
        fetch('/api/admin/field-ai/scoreboard', { headers: authHeaders(token) }),
        fetch('/api/admin/field-ai/unconfirmed-grass-lawns', { headers: authHeaders(token) }),
      ]);
      if (!bRes.ok || !gRes.ok) throw new Error(`HTTP ${!bRes.ok ? bRes.status : gRes.status}`);
      const [bData, gData] = await Promise.all([bRes.json(), gRes.json()]);
      setBoard(bData); setGrass(gData);
    } catch (err) { setLoadError(`Couldn't load Field AI: ${err?.message || 'no answer from the server'}`); } finally { setLoading(false); }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const id = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('flagPhoto') : null;
    if (!id || !UUID_RE.test(id)) return;
    fetch(`/api/admin/field-ai/flag-photo/${encodeURIComponent(id)}`, { headers: authHeaders(token) })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { if (data?.url) setFlagPhoto(data); })
      .catch(() => {});
  }, [token]);

  const confirmGrass = async (customerId, grassType, confirmedAsOf = null) => {
    setSavingId(customerId); setError('');
    try {
      const res = await fetch(`/api/admin/field-ai/confirm-grass/${customerId}`, {
        method: 'POST', headers: authHeaders(token), body: JSON.stringify({ grassType, confirmedAsOf }),
      });
      const data = res.ok ? null : await res.json().catch(() => ({}));
      if (res.status === 409) {
        // Reload first: load() clears the message, so the reason is shown once the fresh list is in.
        await load();
        setError(data.error || 'Customer address changed: the list was reloaded.');
        return;
      }
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setGrass((prev) => prev ? { ...prev, unconfirmedCount: Math.max(0, prev.unconfirmedCount - 1), lawns: prev.lawns.filter((l) => l.customerId !== customerId) } : prev);
    } catch (err) { setError(`Couldn't save the grass type: ${err?.message || 'no answer from the server'}`); } finally { setSavingId(null); }
  };

  if (loading && !board) return <ActionFeedback>Loading Field AI scoreboard…</ActionFeedback>;
  return (
    <div className="space-y-4">
      {loadError && <ActionFeedback error onRetry={load}>{loadError}</ActionFeedback>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <FlagPhotoCard photo={flagPhoto} onClose={() => setFlagPhoto(null)} />
      {board && <ScoreboardGrid board={board} />}
      {board && <EveningSpotCheckCard check={board.mattEveningSpotCheck} asOfDate={board.asOfDate} />}
      {grass && <GrassLockCard grass={grass} savingId={savingId} onConfirm={confirmGrass} onRefresh={load} />}
    </div>
  );
}
