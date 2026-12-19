// client/src/components/dispatch/RevenuePanelV2.jsx
// Monochrome V2 of RevenuePanel. Strict 1:1 on data:
//   - same GET /api/dispatch/jobs?date=X&status=scheduled
//   - same summary math (avg/highValue/upsellFlags/atRisk)
//   - same score thresholds (≥80 protect, 55-79 standard, <55 can move)
//   - use the returned total (the four breakdown fields omit callback points)
// Colors collapse: alert-fg reserved for "<55" (at-risk) only. Score bar + score
// text are zinc-900 (or alert when at-risk). No amber tier.
import { useState, useLayoutEffect, useRef } from 'react';
import { Button, Card, CardBody, UiSurface, cn } from '../ui';

const authHeader = () => ({ Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}` });

// Tier just tracks at-risk vs ok. High/mid both render as neutral zinc-900 —
// the only signal is "do we need eyes on this?" which is the alert case.
function isAtRisk(score) {
  return score < 55;
}

export default function RevenuePanelV2({ date }) {
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  // Latest-wins: a slow response for the previous day must not replace the
  // scores of the day now selected.
  const loadSeqRef = useRef(0);

  async function load() {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(false);
    try {
      const res = await fetch(`/api/dispatch/jobs?date=${date}&status=scheduled`, { headers: authHeader() });
      // A 401/500 body is not a job list — say so instead of rendering the empty state.
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (seq !== loadSeqRef.current) return;
      if (!Array.isArray(data)) throw new Error('Invalid job list');
      const sorted = data.sort((a, b) => (b.job_score || 0) - (a.job_score || 0));
      setJobs(sorted);
    } catch {
      if (seq !== loadSeqRef.current) return;
      setJobs([]);
      setError(true);
    }
    setLoading(false);
  }

  useLayoutEffect(() => { load(); }, [date]);

  const avgScore = jobs.length ? Math.round(jobs.reduce((s, j) => s + (j.job_score || 0), 0) / jobs.length) : null;
  const highValue = jobs.filter((j) => (j.job_score || 0) >= 80).length;
  const atRisk = jobs.filter((j) => (j.job_score || 0) < 55).length;
  const upsellFlags = jobs.filter((j) => (j.upsell_flags || []).length > 0).length;

  const SUMMARY = [
    { label: 'Avg job score', value: avgScore ?? '—', sub: '/ 100' },
    { label: 'Protect slots', value: highValue, sub: 'score ≥ 80' },
    { label: 'Upsell opps', value: upsellFlags, sub: 'flagged jobs' },
    { label: 'Low priority', value: atRisk, sub: 'score < 55', alert: atRisk > 0 },
  ];

  if (loading) return <div role="status" className="text-14 text-ink-secondary py-8 text-center">Loading scores for {date}…</div>;

  if (error) {
    return (
      <Card><CardBody className="p-4 text-center">
        <div role="alert" className="text-14 text-alert-fg mb-3">Failed to load job scores</div>
        <Button variant="secondary" onClick={load}>Retry</Button>
      </CardBody></Card>
    );
  }

  return (
    <UiSurface density="comfortable">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
        {SUMMARY.map((s) => (
          <Card key={s.label}>
            <CardBody className="p-4">
              <div className="text-14 font-medium text-ink-secondary">{s.label}</div>
              <div
                className={cn(
                  'u-nums text-22 font-semibold tracking-tight mt-2 leading-none',
                  s.alert ? 'text-alert-fg' : 'waves-heading'
                )}
              >
                {s.value}
              </div>
              <div className="text-14 text-ink-secondary mt-1">{s.sub}</div>
            </CardBody>
          </Card>
        ))}
      </div>

      <Card>
        <CardBody className="p-4">
          <h3 className="m-0 text-14 font-semibold waves-heading mb-3">Job scores · {date}</h3>
          {!jobs.length ? (
            <div className="text-14 text-ink-secondary py-6 text-center">No jobs found for {date}</div>
          ) : (
            <div>
              {jobs.map((job) => {
                const score = job.job_score || 0;
                const flags = job.upsell_flags || [];
                const risk = isAtRisk(score);
                return (
                  <div
                    key={job.id}
                    className={cn(
                      'flex items-center gap-3 p-3.5 mb-2.5',
                      risk ? 'waves-tint-alert' : 'waves-surface-tile'
                    )}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="text-14 font-semibold text-ink-primary truncate">{job.customer_name}</div>
                      <div className="text-14 text-ink-secondary mt-0.5">
                        {job.service_type?.replace(/_/g, ' ')} · {job.waveguard_tier !== 'none' ? job.waveguard_tier : job.job_category}
                      </div>
                      {flags.length > 0 && (
                        <div className="flex gap-1.5 mt-1.5 flex-wrap">
                          {flags.map((f, i) => (
                            <span key={i} className="text-14 waves-pill-selected px-2 py-0.5 rounded-md">
                              {f}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="flex-shrink-0 text-right">
                      <div
                        className={cn(
                          'u-nums text-18 font-semibold',
                          risk ? 'text-alert-fg' : 'waves-heading'
                        )}
                      >
                        {score}
                      </div>
                      <div className="w-24 h-2 waves-progress-track mt-1 overflow-hidden">
                        <div
                          className={cn('h-full transition-all', risk ? 'bg-alert-fg rounded-full' : 'waves-progress-fill')}
                          style={{ width: `${Math.max(0, Math.min(100, score))}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardBody>
      </Card>
    </UiSurface>
  );
}
