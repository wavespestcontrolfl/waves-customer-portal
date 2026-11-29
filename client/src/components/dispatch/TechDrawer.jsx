/**
 * <TechDrawer> — slide-in panel that opens when a tech is selected
 * in the roster (left pane) or by clicking a tech pin on the map.
 * Mirrors <JobDrawer> in shape and race-safety pattern; differs in
 * that v1 is read-only — no per-tech actions land in this PR.
 *
 * Hydration:
 *   GET /api/admin/dispatch/techs/:id on open. Fetches fresh on every
 *   re-open because broadcasts (dispatch:tech_status / dispatch:alert)
 *   may have moved the world while the drawer was closed.
 *
 * Race-safety:
 *   Per-request sequence token (fetchSeqRef). Every fetch increments
 *   the ref and captures its own seq; only the request whose seq
 *   still matches fetchSeqRef.current is allowed to apply state. This
 *   covers two race patterns:
 *     1. Cross-tech: A → B reopen before A's fetch resolves
 *     2. Same-tech: A → close → A again before first fetch resolves
 *   An id-only guard catches (1) but not (2) — Codex P2 on PR #315.
 *
 *   On selection change we ALSO synchronously clear `tech` and `error`
 *   so the body falls through to the "Loading…" branch instead of
 *   rendering stale data — same pattern as JobDrawer (Codex P1 #303).
 *
 * Tier 1 V2 styling: Sheet + Card / Badge / Button primitives, zinc
 * ramp, fontWeight 400/500 only, 14px text minimum.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Sheet, SheetHeader, SheetBody, Badge, Button, Card, cn } from '../ui';
import TechOutSection from './TechOutSection';
import { formatWindowWithPlanned } from '../../lib/arrivalWindowDisplay';
import { usePlannedArrivals } from './usePlannedArrivals';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminAuthHeaders() {
  const token = localStorage.getItem('waves_admin_token');
  return token
    ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };
}

const STATUS_TONE = {
  en_route:    'strong',
  on_site:     'strong',
  wrapping_up: 'neutral',
  driving:     'strong',
  break:       'neutral',
  idle:        'neutral',
};

const JOB_STATUS_TONE = {
  en_route:    'strong',
  on_site:     'strong',
  completed:   'neutral',
  cancelled:   'neutral',
  skipped:     'neutral',
  pending:     'neutral',
  confirmed:   'neutral',
  rescheduled: 'neutral',
};

function Field({ label, children }) {
  if (children == null || children === '') return null;
  return (
    <div className="mb-3">
      <div className="text-11 uppercase tracking-label font-medium text-ink-tertiary mb-1">
        {label}
      </div>
      <div className="text-14 text-ink-primary">{children}</div>
    </div>
  );
}

function formatWindow(start, end, plannedArrivalMin = null) {
  return formatWindowWithPlanned({ windowStart: start, windowEnd: end, plannedArrivalMin, compact: true });
}

function customerLine(stop) {
  if (!stop.customer_first_name) return null;
  // Full last name is OK on this admin-authenticated drawer.
  return [stop.customer_first_name, stop.customer_last_name].filter(Boolean).join(' ');
}

function techPlannedTargetId(tech) {
  return tech && Array.isArray(tech.route) && tech.route.length ? tech.id : null;
}

function techPlannedRefreshKey(tech) {
  if (!tech || !Array.isArray(tech.route)) return '';
  return tech.route.map((s) => `${s.job_id}:${s.window_start || ''}:${s.status || ''}`).join('|');
}

function stopPlannedArrivalMin(stop, plannedArrivals) {
  if (stop.planned_arrival_min != null) return stop.planned_arrival_min;
  const hit = plannedArrivals[String(stop.job_id)];
  return hit ? hit.planned_arrival_min : null;
}

function RouteStop({ stop, plannedArrivalMin = null }) {
  return (
    <Card className="px-3 py-2 mb-2">
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="text-12 text-ink-tertiary tabular-nums">
          {formatWindow(stop.window_start, stop.window_end, plannedArrivalMin) || 'Anytime'}
        </div>
        <Badge tone={JOB_STATUS_TONE[stop.status] || 'neutral'}>{stop.status}</Badge>
      </div>
      <div className="text-14 font-medium text-ink-primary truncate">
        {customerLine(stop) || (
          <span className="text-ink-tertiary italic">No customer</span>
        )}
      </div>
      {stop.service_type && (
        <div className="text-12 text-ink-secondary truncate">
          {stop.service_type}
        </div>
      )}
      {stop.address && (
        <div className="text-12 text-ink-tertiary truncate" title={stop.address}>
          {stop.address}
        </div>
      )}
    </Card>
  );
}

export default function TechDrawer({ techId, onClose, onAbsenceChanged }) {
  const [tech, setTech] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const plannedArrivals = usePlannedArrivals(
    techPlannedTargetId(tech),
    tech?.today?.scheduled_date,
    techPlannedRefreshKey(tech)
  );

  // Monotonic sequence token. Each fetch increments and captures its
  // own seq; only the request whose seq still matches fetchSeqRef
  // .current is allowed to commit state. See Race-safety in the
  // header for the two patterns this covers.
  const fetchSeqRef = useRef(0);

  const fetchTech = useCallback(async (id) => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE}/admin/dispatch/techs/${id}`, {
        headers: adminAuthHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (fetchSeqRef.current !== seq) return;
      setTech(data);
    } catch (err) {
      if (fetchSeqRef.current !== seq) return;
      setError(err.message || 'Failed to load tech');
    } finally {
      if (fetchSeqRef.current === seq) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Bump the seq on every selection change so any in-flight fetch
    // becomes stale and won't apply state — even if the new techId
    // equals the old one (same-tech reopen). The next fetchTech call
    // bumps it again.
    fetchSeqRef.current += 1;
    setTech(null);
    setError(null);
    if (techId) fetchTech(techId);
  }, [techId, fetchTech]);

  // TechOutSection's onChanged fires after a mark-out/clear mutation.
  // onAbsenceChanged (the parent's callback) only refreshes the board
  // roster — this drawer's own `tech` state (today's counts, route,
  // out_today badge) would otherwise stay stale until the next open.
  // Re-running fetchTech(techId) rides the same seq-ref race guard as
  // every other fetch, so a stale response from a since-superseded
  // selection still can't clobber newer state.
  // The section reports which tech its mutation was for; a callback that
  // arrives after the drawer moved to another tech (close, reopen on B while
  // A's request was still in flight) must not refetch A over B's details.
  const techIdRef = useRef(techId);
  techIdRef.current = techId;
  const handleAbsenceChanged = useCallback((changedTechId) => {
    // The board refresh is unconditional — the server committed the change.
    onAbsenceChanged?.();
    // The drawer's own details refetch only for the tech it still shows.
    if (!changedTechId || changedTechId === techIdRef.current) {
      if (techIdRef.current) fetchTech(techIdRef.current);
    }
  }, [onAbsenceChanged, fetchTech]);

  const open = !!techId;

  return (
    <Sheet open={open} onClose={onClose} width="md" ariaLabel={tech ? `${tech.name} technician details` : 'Technician details'}>
      <SheetHeader>
        <div className="flex items-center gap-3 min-w-0">
          <h2 className="text-18 font-medium text-ink-primary truncate">
            {tech ? tech.name : 'Tech'}
          </h2>
          {tech && (
            <Badge tone={STATUS_TONE[tech.status] || 'neutral'}>
              {tech.status || 'idle'}
            </Badge>
          )}
        </div>
        <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
          Close
        </Button>
      </SheetHeader>

      <SheetBody>
        {loading && !tech && (
          <div className="text-14 text-ink-tertiary">Loading tech…</div>
        )}
        {error && (
          <div className="text-14 text-alert-fg mb-3">{error}</div>
        )}
        {tech && (
          <>
            <Field label="Role">{tech.role}</Field>
            <Field label="Phone">
              {tech.phone ? (
                <a
                  href={`tel:${tech.phone}`}
                  className="text-waves-blue hover:underline"
                >
                  {tech.phone}
                </a>
              ) : null}
            </Field>
            <Field label="Email">
              {tech.email ? (
                <a
                  href={`mailto:${tech.email}`}
                  className="text-waves-blue hover:underline"
                >
                  {tech.email}
                </a>
              ) : null}
            </Field>

            <div className="mt-2 mb-4 grid grid-cols-3 gap-2">
              <Card className="p-3">
                <div className="text-11 uppercase tracking-label font-medium text-ink-tertiary">
                  Done
                </div>
                <div className="text-18 tabular-nums text-ink-primary">
                  {tech.today.completed}/{tech.today.total}
                </div>
              </Card>
              <Card className="p-3">
                <div className="text-11 uppercase tracking-label font-medium text-ink-tertiary">
                  Open Late
                </div>
                <div
                  className={cn(
                    'text-18 tabular-nums',
                    tech.today.late_count > 0 ? 'text-alert-fg' : 'text-ink-primary'
                  )}
                >
                  {tech.today.late_count}
                </div>
              </Card>
              <Card className="p-3">
                <div className="text-11 uppercase tracking-label font-medium text-ink-tertiary">
                  Active
                </div>
                <div className="text-14 text-ink-primary">
                  {tech.active ? 'Yes' : 'No'}
                </div>
              </Card>
            </div>

            <TechOutSection techId={techId} techName={tech.name} onChanged={handleAbsenceChanged} />

            <div className="text-11 uppercase tracking-label font-medium text-ink-tertiary mb-2">
              Today's route
            </div>
            {tech.route.length === 0 ? (
              <div className="text-14 text-ink-tertiary">
                No jobs scheduled for today.
              </div>
            ) : (
              tech.route.map((stop) => (
                <RouteStop key={stop.job_id} stop={stop} plannedArrivalMin={stopPlannedArrivalMin(stop, plannedArrivals)} />
              ))
            )}
          </>
        )}
      </SheetBody>
    </Sheet>
  );
}
