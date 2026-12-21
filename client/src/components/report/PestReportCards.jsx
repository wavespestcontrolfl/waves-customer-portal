import { COLORS, FONTS } from '../../theme-brand';
import { SectionCard, SectionTitle, TEXT, BODY } from './photoReportCard';

// Urgency stays as plain text (no chip, owner 2026-09-04).
const URGENCY_LABEL = {
  high: 'Worth addressing quickly',
  moderate: 'Worth getting ahead of',
  low: 'No emergency',
};

const SAFETY_LABELS = [
  ['venomous', 'Venomous — don’t handle'],
  ['stinging', 'Can sting'],
  ['disease_vector', 'Can carry disease'],
  ['structural_threat', 'Can damage structures'],
];

function IdentifiedCard({ report }) {
  const safetyFlags = SAFETY_LABELS.filter(([key]) => report.safety && report.safety[key]);
  return (
    <SectionCard>
      <p style={{ margin: 0, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 20, lineHeight: 1.3, color: TEXT }}>
        {/* Generic labels arrive lowercase ("an ant species") and read as a
            sentence; named labels ("Ghost Ants", "Likely Ghost Ants") stand
            alone as the headline. Inspection-first IDs (termite/rodent/
            bed-bug signs) are hedged even at high confidence — the photo is
            suggestive, the free inspection confirms — so a plainly-named
            hedged label must not render as a confirmed finding. */}
        {(() => {
          const label = report.identified?.label || '';
          if (!label) return 'We took a close look';
          if (/^[a-z]/.test(label)) return `We identified ${label}`;
          if (report.identified?.hedged && !/^Likely\b/.test(label)) return `Possible ${label}`;
          return label;
        })()}
      </p>
      <p style={{ margin: '12px 0 0', fontSize: 15, fontWeight: 600, color: TEXT, lineHeight: 1.5 }}>
        {report.not_a_pest ? 'Good news' : (URGENCY_LABEL[report.urgency] || URGENCY_LABEL.low)}
      </p>
      {/* Safety flags stay as one plain line — the chips are gone (owner
          2026-09-04) but "don't handle" must still be said. */}
      {safetyFlags.length ? (
        <p style={{ margin: '12px 0 0', fontSize: 16, fontWeight: 700, color: COLORS.red, lineHeight: 1.5 }}>
          {safetyFlags.map(([, label]) => label).join(' · ')}
        </p>
      ) : null}
    </SectionCard>
  );
}

function RecommendationCard({ recommendation, nextStep }) {
  return (
    <SectionCard>
      <SectionTitle>Our recommendation</SectionTitle>
      <p style={{ margin: '0 0 6px', fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16, color: TEXT }}>
        {recommendation.service_label}
        {recommendation.inspection_required ? ' — starting with a free inspection' : ''}
      </p>
      {recommendation.note ? (
        <p style={{ margin: 0, color: BODY, fontSize: 16, lineHeight: 1.55 }}>{recommendation.note}</p>
      ) : null}
      {nextStep ? (
        <p style={{ margin: '10px 0 0', color: BODY, fontSize: 16, lineHeight: 1.55 }}>{nextStep}</p>
      ) : null}
    </SectionCard>
  );
}

// What the pest read found, as the customer reads it. No header, price or call
// to action, so the same cards fit wherever the read is shown.
export default function PestReportCards({ report }) {
  return (
    <>
      <IdentifiedCard report={report} />
      {report.about ? (
        <SectionCard>
          <SectionTitle>{report.not_a_pest ? 'Why this one’s fine' : 'What you should know'}</SectionTitle>
          <p style={{ margin: 0, color: BODY, fontSize: 16, lineHeight: 1.6 }}>{report.about}</p>
        </SectionCard>
      ) : null}
      {report.recommendation ? <RecommendationCard recommendation={report.recommendation} nextStep={report.next_step} /> : null}
    </>
  );
}
