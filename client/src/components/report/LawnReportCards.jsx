import { COLORS, FONTS } from '../../theme-brand';
import { DOC_EYEBROW } from '../../theme-doc';
import { estimateInnerBox, ESTIMATE_CARD_BORDER } from '../estimate/cardStyles';
import { SectionCard, SectionTitle, TEXT, BODY } from './photoReportCard';
import LawnPhotoCards from './LawnPhotoCards';

const BORDER = ESTIMATE_CARD_BORDER;
const SEVERITY_DOT = { mild: COLORS.green, moderate: COLORS.orange, severe: COLORS.red };

function OverviewCard({ report, hasFindings }) {
  return (
    <SectionCard>
      {/* The server's overall assessment stays, as text (no chip). */}
      <p style={{ margin: '0 0 8px', color: TEXT, fontSize: 15, fontWeight: 600, lineHeight: 1.5 }}>
        Overall: {report.overall_status || 'Reviewed'}
      </p>
      {report.summary ? (
        <p style={{ margin: 0, color: BODY, fontSize: 16, lineHeight: 1.6 }}>{report.summary}</p>
      ) : null}
      {/* Fixed server line, only when the assessment recorded sod still rooting. */}
      {report.new_sod ? (
        <p style={{ margin: report.summary ? '10px 0 0' : 0, color: BODY, fontSize: 16, lineHeight: 1.6 }}>{report.new_sod}</p>
      ) : null}
      {/* A report sent with photos but no findings still says what the read was based on. */}
      {!hasFindings && report.basis ? (
        <p style={{ margin: '8px 0 0', color: BODY, fontSize: 14, lineHeight: 1.5 }}>{report.basis}</p>
      ) : null}
    </SectionCard>
  );
}

function FindingsCard({ findings, basis }) {
  return (
    <SectionCard>
      <SectionTitle>What we found</SectionTitle>
      {/* How many photos the read used (server sentence; absent unless the evidence gate is live). */}
      {basis ? <p style={{ margin: '-4px 0 12px', color: BODY, fontSize: 14, lineHeight: 1.5 }}>{basis}</p> : null}
      <div style={{ display: 'grid', gap: 10 }}>
        {findings.map((f, i) => (
          <div key={`${f.name}-${i}`} style={estimateInnerBox({ borderLeft: `4px solid ${SEVERITY_DOT[f.severity] || COLORS.teal}`, padding: '12px 14px' })}>
            <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16, color: TEXT, marginBottom: f.customer_note ? 4 : 0 }}>{f.name}</div>
            {f.customer_note ? <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5 }}>{f.customer_note}</div> : null}
            {/* Why we think so: fixed server copy for this finding (what it looks like, how sure, what would settle it). */}
            {f.evidence?.why ? (
              <div data-testid="finding-evidence" style={{ marginTop: 8, paddingTop: 8, borderTop: `1px solid ${BORDER}` }}>
                <div data-gt="eyebrow" style={{ ...DOC_EYEBROW, marginBottom: 4 }}>Why we think so</div>
                <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5 }}>{f.evidence.why}</div>
                {f.evidence.certainty ? <div style={{ fontSize: 14, color: BODY, lineHeight: 1.5, marginTop: 4 }}>{f.evidence.certainty}</div> : null}
                {f.evidence.confirm ? <div style={{ fontSize: 14, color: BODY, lineHeight: 1.5, marginTop: 2 }}>{f.evidence.confirm}</div> : null}
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </SectionCard>
  );
}

// The plan: watering + expectations + watch items.
function PlanCard({ report }) {
  const watering = report.watering || {};
  const expectationItems = Object.entries(report.expectations || {}).filter(([, v]) => v);
  const watchItems = (report.watch_items || []).filter(Boolean);
  if (!(watering.customer_sequence || watering.restriction_summary || expectationItems.length || watchItems.length)) return null;
  return (
    <SectionCard>
      <SectionTitle>Your plan &amp; what to expect</SectionTitle>
      {watering.customer_sequence ? (
        <p style={{ margin: '0 0 10px', color: BODY, fontSize: 16, lineHeight: 1.55 }}>{watering.customer_sequence}</p>
      ) : null}
      {watering.restriction_summary ? (
        <p style={{ margin: '0 0 10px', color: BODY, fontSize: 14, lineHeight: 1.5 }}>{watering.restriction_summary}</p>
      ) : null}
      {expectationItems.length ? (
        <ul style={{ margin: '6px 0 0', padding: '0 0 0 18px', color: BODY, fontSize: 16, lineHeight: 1.6 }}>
          {expectationItems.map(([key, val]) => <li key={key}>{val}</li>)}
        </ul>
      ) : null}
      {watchItems.length ? (
        <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${BORDER}` }}>
          <div data-gt="eyebrow" style={{ ...DOC_EYEBROW, marginBottom: 6 }}>What we&apos;ll keep an eye on</div>
          <ul style={{ margin: 0, padding: '0 0 0 18px', color: BODY, fontSize: 16, lineHeight: 1.6 }}>
            {watchItems.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        </div>
      ) : null}
    </SectionCard>
  );
}

// What the lawn read found, as the customer reads it. No header, price or call
// to action, so the same cards fit wherever the read is shown.
export default function LawnReportCards({ report, hidePhotos = false }) {
  // A report made of photo cards (staff-created) prints those and nothing below.
  if (report.cards) return <LawnPhotoCards cards={report.cards} withHeadline hidePhotos={hidePhotos} />;
  const findings = Array.isArray(report.findings) ? report.findings : [];
  return (
    <>
      <OverviewCard report={report} hasFindings={findings.length > 0} />
      {findings.length ? <FindingsCard findings={findings} basis={report.basis} /> : null}
      <PlanCard report={report} />
      {report.seasonal_context ? (
        <SectionCard>
          <div data-gt="eyebrow" style={{ ...DOC_EYEBROW, marginBottom: 6 }}>Right now in Southwest Florida</div>
          <p style={{ margin: 0, color: BODY, fontSize: 16, lineHeight: 1.55 }}>{report.seasonal_context}</p>
        </SectionCard>
      ) : null}
    </>
  );
}
