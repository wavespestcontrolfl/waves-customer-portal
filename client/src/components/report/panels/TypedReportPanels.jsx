import { Fragment } from 'react';
import ReportText from '../ReportSections';
import { formatTimelineDate } from './reportPanelUtils';

/**
 * Today's Result — the opening card on typed specialty reports (rodent
 * trapping, bed bug, cockroach, etc.). Renders the customer summary that was
 * generated and persisted at completion time (typedReportSnapshot) — what was
 * found, what we did, what happens next — never recomputed client-side.
 */
export function TodaysResultCard({ typedReport, sectionId = 'todays-result', bodyOverride = null, reportSections = null, nextVisitLabel = null }) {
  const result = typedReport?.todaysResult;
  if (!result?.headline) return null;
  let body = bodyOverride || result.body;
  if (bodyOverride) {
    const headline = String(result.headline).replace(/\.$/, '');
    if (body.startsWith(headline) && /^[.!?]/.test(body.slice(headline.length))) {
      body = body.slice(headline.length).replace(/^[.!?]\s*/, '').trim() || result.body;
    }
  }
  return (
    <section data-glass="card" className="report-card" data-section="todays-result" id={sectionId}>
      <div className="section-eyebrow">
        {typedReport.isProgressVisit ? typedReport.reportTypeLabel : "Today's result"}
      </div>
      {/* Strip a trailing period — headlines aren't sentences, and snapshots
          persisted before the 2026-07-21 template fix still carry one. */}
      <h2>{String(result.headline).replace(/\.$/, '')}</h2>
      {body && <ReportText text={body} sections={reportSections} nextVisitLabel={nextVisitLabel} className="ai-summary-body" />}
      {result.nextStep && !(body || '').includes(result.nextStep) && (
        <div className="ai-summary-bullets">
          <div className="ai-summary-bullet">{result.nextStep}</div>
        </div>
      )}
    </section>
  );
}

// Visually-hidden but real DOM text (screen readers + copy-paste see it).
const CHIP_SEPARATOR_STYLE = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
};

export function TypedFindingsCard({ typedReport, sectionId = 'typed-findings' }) {
  const rawItems = typedReport?.findings;
  const hasTileText = (item) => {
    const text = item?.customerValueLabel != null && item.customerValueLabel !== ''
      ? String(item.customerValueLabel)
      : (item?.value != null ? String(item.value) : '');
    return !!text.trim();
  };
  const items = Array.isArray(rawItems) ? rawItems.filter(hasTileText) : [];
  if (!items.length) return null;
  return (
    <section data-glass="card" className="sr-section" id={sectionId} data-section="typed-findings">
      <h2>What we found &amp; did</h2>
      <dl
        className="report-template-stack"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
          gap: 12,
          margin: 0,
        }}
      >
        {items.map((item) => {
          const text = item.customerValueLabel != null && item.customerValueLabel !== ''
            ? String(item.customerValueLabel)
            : (item.value != null ? String(item.value) : '');
          const chips = Array.isArray(item.customerValueParts) && item.customerValueParts.length > 1
            ? item.customerValueParts
            : null;
          return (
            <div
              key={item.fieldKey}
              style={{
                background: 'var(--wash)',
                border: '1px solid var(--line)',
                borderRadius: 12,
                padding: '14px 16px',
                gridColumn: !chips && text.length > 90 ? '1 / -1' : undefined,
              }}
            >
              <dt
                style={{
                  fontSize: 14,
                  letterSpacing: '0.06em',
                  textTransform: 'uppercase',
                  color: 'var(--muted)',
                  fontWeight: 600,
                  marginBottom: 6,
                }}
              >
                {item.customerLabel}
              </dt>
              {chips ? (
                <dd style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: 0 }}>
                  {chips.map((chip, idx) => (
                    <Fragment key={chip}>
                      {idx > 0 && <span style={CHIP_SEPARATOR_STYLE}>, </span>}
                      <span
                        className="sr-ink"
                        style={{
                          display: 'inline-block',
                          background: 'var(--paper)',
                          border: '1px solid var(--line)',
                          borderRadius: 999,
                          padding: '4px 10px',
                          fontSize: 14,
                          color: '#04395E',
                          lineHeight: 1.4,
                        }}
                      >
                        {chip}
                      </span>
                    </Fragment>
                  ))}
                </dd>
              ) : (
                <dd className="sr-ink" style={{ fontSize: 14, color: '#04395E', lineHeight: 1.5, margin: 0 }}>
                  {text}
                </dd>
              )}
            </div>
          );
        })}
      </dl>
    </section>
  );
}

/**
 * D2: cross-visit timeline for typed trend programs (trap checks, bait
 * stations, roach knockdowns).
 */
export function TypedVisitTimelineCard({ timeline, sectionId = 'typed-visit-timeline' }) {
  const visits = Array.isArray(timeline?.visits) ? timeline.visits.filter(Boolean) : [];
  if (visits.length < 2) return null;
  return (
    <section data-glass="card" className="sr-section" id={sectionId} data-section="typed-visit-timeline">
      <h2>Visit history</h2>
      <ol style={{ listStyle: 'none', margin: 0, padding: 0, position: 'relative' }}>
        {visits.map((visit, i) => {
          const isLast = i === visits.length - 1;
          return (
            <li
              key={visit.serviceRecordId || `${visit.serviceDate}-${i}`}
              style={{ display: 'flex', gap: 14, position: 'relative', paddingBottom: isLast ? 0 : 18 }}
            >
              {!isLast && (
                <span
                  aria-hidden="true"
                  style={{ position: 'absolute', left: 6, top: 18, bottom: 0, width: 2, background: 'var(--line)' }}
                />
              )}
              <span
                aria-hidden="true"
                style={{
                  flex: 'none',
                  width: 14,
                  height: 14,
                  marginTop: 4,
                  borderRadius: 999,
                  border: '2px solid #04395E',
                  background: visit.isCurrent ? '#04395E' : 'var(--paper)',
                  zIndex: 1,
                }}
              />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 14, color: 'var(--muted)' }}>
                    {formatTimelineDate(visit.serviceDate)}
                  </span>
                  {visit.isCurrent && (
                    <span
                      style={{
                        fontSize: 14,
                        color: '#04395E',
                        background: 'var(--wash)',
                        border: '1px solid var(--line)',
                        borderRadius: 999,
                        padding: '1px 8px',
                        lineHeight: 1.4,
                      }}
                    >
                      This visit
                    </span>
                  )}
                </div>
                {visit.headline && (
                  <div className="sr-ink" style={{ fontSize: 16, color: '#04395E', lineHeight: 1.45, marginTop: 2 }}>
                    {visit.headline}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * Heading for a companion typed section (combined-service-completions.md).
 */
export function CompanionSectionHeader({ companion }) {
  const title = companion.typeLabel || companion.reportTypeLabel || 'Additional service';
  if (companion.internalOnly) {
    return (
      <section data-glass="card" className="report-action-bar" aria-label="Internal review notice">
        <div className="section-eyebrow">Internal Review</div>
        <h2 className="report-action-title">{title}</h2>
        <p className="report-action-copy">
          This section is stored for staff review only. The customer copy of
          this report does not include it.
        </p>
      </section>
    );
  }
  return (
    <section data-glass="card" className="sr-section" data-section="companion-heading">
      <div className="section-eyebrow">Also completed this visit</div>
      <h2 style={{ margin: 0 }}>{title}</h2>
    </section>
  );
}
