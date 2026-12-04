import { Calendar, History } from 'lucide-react';
import { COLORS, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';

const { text: TEXT, body: BODY, muted: MUTED } = CUSTOMER_SURFACE;

function RelevanceCard({ testId, title, icon, iconBg, iconColor, children }) {
  return (
    <section data-glass="card" data-testid={testId} className="sr-section" aria-label={title}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        <span
          aria-hidden="true"
          style={{
            width: 34, height: 34, borderRadius: 10, background: iconBg, color: iconColor,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          }}
        >
          {icon}
        </span>
        <h2 style={{ margin: 0, fontFamily: FONTS.heading, fontSize: 18, fontWeight: 700, color: TEXT }}>{title}</h2>
      </div>
      {children}
    </section>
  );
}

export function VisitContinuityCard({ continuity }) {
  if (!continuity || !Array.isArray(continuity.lines) || !continuity.lines.length) return null;
  return (
    <RelevanceCard
      testId="visit-continuity-card"
      title={continuity.title || 'Since Your Last Visit'}
      icon={<History size={18} />}
      iconBg="#EDF6FC"
      iconColor={COLORS.glassNavy}
    >
      <div style={{ display: 'grid', gap: 8 }}>
        {continuity.lines.map((line, idx) => (
          <p key={idx} style={{ margin: 0, fontSize: 15, lineHeight: 1.55, color: BODY }}>{line}</p>
        ))}
      </div>
      {continuity.footnote ? <p style={{ margin: '10px 0 0', fontSize: 14, lineHeight: 1.5, color: MUTED }}>{continuity.footnote}</p> : null}
    </RelevanceCard>
  );
}

export function SeasonalContextCard({ seasonal }) {
  if (!seasonal || !seasonal.body) return null;
  const baseTitle = seasonal.title || 'This Season in Southwest Florida';
  const heading = seasonal.monthLabel ? `${baseTitle} (${seasonal.monthLabel})` : baseTitle;
  return (
    <RelevanceCard testId="seasonal-context-card" title={heading} icon={<Calendar size={18} />} iconBg="#ECFDF3" iconColor="#166534">
      <p style={{ margin: 0, fontSize: 15, lineHeight: 1.55, color: BODY }}>{seasonal.body}</p>
    </RelevanceCard>
  );
}

export default function ReportRelevanceSection({ relevance, mode = 'live' }) {
  if (mode !== 'live' || !relevance || (!relevance.continuity && !relevance.seasonal)) return null;
  return (
    <>
      <VisitContinuityCard continuity={relevance.continuity} />
      <SeasonalContextCard seasonal={relevance.seasonal} />
    </>
  );
}
