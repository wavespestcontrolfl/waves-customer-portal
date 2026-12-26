import { COLORS, FONTS } from '../../theme-brand';
import Icon from '../Icon';
import { estimateInnerBox } from '../estimate/cardStyles';
import { SectionCard, SectionTitle, TEXT, BODY } from './photoReportCard';

// A staff-created lawn assessment as photo cards (owner 2026-12-24 "ok go"), in the
// quote page's own parts. Every word comes from the server (lawn-cards/page.js).
const LINE = { margin: 0, color: BODY, fontSize: 16, lineHeight: 1.55 };
const capitalized = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// The photo sits above the words on a phone, and beside them on a wider screen.
const LAYOUT_CSS = `
  .lawn-photo-card { display: grid; grid-template-columns: minmax(0, 1fr); overflow: hidden; }
  .lawn-photo-card__photo { position: relative; aspect-ratio: 4 / 3; }
  .lawn-photo-card__photo img { display: block; width: 100%; height: 100%; object-fit: cover; }
  .lawn-steps { list-style: none; margin: 0; padding: 0; }
  .lawn-steps li { position: relative; margin-left: 7px; padding: 0 0 16px 24px; border-left: 2px solid rgba(4, 57, 94, 0.18); }
  .lawn-steps li:last-child { padding-bottom: 0; border-left-color: transparent; }
  .lawn-steps li::before { content: ""; position: absolute; left: -8px; top: 4px; width: 14px; height: 14px; border-radius: 7px; background: ${COLORS.yellow}; }
  @media (min-width: 641px) {
    .lawn-photo-card[data-photo="true"] { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); }
    .lawn-photo-card__photo { align-self: start; }
  }
  @media print { .lawn-photo-card, .lawn-steps li { break-inside: avoid; } }
`;

function headlineFor(cards, firstName) {
  if (!cards.headline) return firstName ? `${firstName}, here is what we saw on your lawn` : 'Here is what we saw on your lawn';
  return firstName ? `${firstName}, ${cards.headline}` : capitalized(cards.headline);
}

export function LawnAssessmentHeader({ cards, firstName }) {
  return (
    <div className="report-header">
      <h1 className="sr-title report-header-title">{headlineFor(cards, firstName)}</h1>
      {cards.intro ? <p style={{ ...LINE, marginTop: 10 }}>{cards.intro}</p> : null}
      <p style={{ margin: '10px 0 0', color: TEXT, fontSize: 14, fontWeight: 600 }}>{cards.dated}</p>
    </div>
  );
}

const HEADING = { margin: 0, fontFamily: FONTS.heading, fontWeight: 700, lineHeight: 1.3, color: TEXT };

function FindingCard({ finding, number, urls }) {
  const url = urls[finding.photos?.[0]];
  // A copy an estimate froze before the fixes has none.
  const fixes = finding.fixes || [];
  return (
    <article className="lawn-photo-card" data-photo={Boolean(url)} data-glass="soft" style={estimateInnerBox({ padding: 0 })}>
      {url ? (
        <div className="lawn-photo-card__photo">
          <img src={url} alt={finding.title} />
          <span aria-hidden="true" style={{ position: 'absolute', top: 10, left: 10, width: 28, height: 28, borderRadius: 14, display: 'grid', placeItems: 'center', background: COLORS.yellow, color: TEXT, fontFamily: FONTS.heading, fontSize: 14, fontWeight: 700 }}>{number}</span>
        </div>
      ) : null}
      <div style={{ padding: '14px 16px 16px', display: 'grid', gap: 10, alignContent: 'start' }}>
        <h3 style={{ ...HEADING, fontSize: 18 }}>{finding.title}</h3>
        <p style={LINE}>{finding.see} {finding.could_be}</p>
        {finding.visit || fixes.length ? <h4 style={{ ...HEADING, marginTop: 4, fontSize: 16 }}>What we would do</h4> : null}
        {finding.visit ? <p style={LINE}>On your first visit: {finding.visit}</p> : null}
        {fixes.map((fix) => (
          <div key={fix.when} style={{ borderLeft: `3px solid ${COLORS.yellow}`, padding: '2px 0 2px 12px' }}>
            <h5 style={{ ...HEADING, fontSize: 16, fontWeight: 600 }}>{fix.when}</h5>
            <p style={LINE}>{fix.text}</p>
          </div>
        ))}
        {finding.first ? <p style={{ ...LINE, color: TEXT, fontWeight: 600 }}>{finding.first}</p> : null}
      </div>
    </article>
  );
}

function ShortFinding({ finding, urls }) {
  const url = urls[finding.photos?.[0]];
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
      {url ? <img src={url} alt="" style={{ width: 72, height: 72, flex: 'none', objectFit: 'cover', borderRadius: 10 }} /> : null}
      <div style={{ minWidth: 0 }}>
        <h4 style={{ ...HEADING, fontSize: 16 }}>{finding.title}</h4>
        <p style={LINE}>{finding.could_be} {finding.visit}</p>
      </div>
    </div>
  );
}

function Findings({ findings, urls }) {
  const short = findings.filter((finding) => finding.short);
  return (
    <div style={{ display: 'grid', gap: 14 }}>
      {findings.filter((finding) => !finding.short).map((finding, i) => <FindingCard key={finding.id} finding={finding} number={i + 1} urls={urls} />)}
      {short.length ? <h3 style={{ ...HEADING, marginTop: 4, fontSize: 18 }}>Smaller things</h3> : null}
      {short.map((finding) => <ShortFinding key={finding.id} finding={finding} urls={urls} />)}
    </div>
  );
}

function StepsCard({ plan }) {
  return (
    <SectionCard>
      <SectionTitle>Your lawn, step by step</SectionTitle>
      {plan.based_on ? <p style={{ ...LINE, marginBottom: 14 }}>{plan.based_on}</p> : null}
      <ol className="lawn-steps">
        {plan.steps.map((step) => (
          <li key={step.what}>
            <h3 style={{ ...HEADING, fontSize: 16 }}>{step.when}</h3>
            <p style={LINE}>{step.what}</p>
          </li>
        ))}
      </ol>
    </SectionCard>
  );
}

export default function LawnPhotoCards({ cards, withHeadline = false, hidePhotos = false }) {
  const urls = hidePhotos ? {} : cards.photo_urls || {};
  return (
    <>
      <style>{LAYOUT_CSS}</style>
      {withHeadline ? (
        <SectionCard>
          <SectionTitle>{headlineFor(cards, null)}</SectionTitle>
          {cards.intro ? <p style={LINE}>{cards.intro}</p> : null}
          <p style={{ margin: '10px 0 0', color: TEXT, fontSize: 14, fontWeight: 600 }}>{cards.dated}</p>
        </SectionCard>
      ) : null}
      <SectionCard>
        <SectionTitle>What we found</SectionTitle>
        {cards.findings.length ? (
          <Findings findings={cards.findings} urls={urls} />
        ) : <p style={LINE}>{cards.healthy ? 'Nothing in these photos needs attention right now.' : 'Ask us what we saw in these photos.'}</p>}
      </SectionCard>
      {cards.plan ? <StepsCard plan={cards.plan} /> : null}
      {cards.tips.length ? (
        <SectionCard>
          <SectionTitle>What you can do now</SectionTitle>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 10 }}>
            {cards.tips.map((tip) => (
              <li key={tip} style={{ ...LINE, display: 'flex', gap: 10 }}>
                <Icon name="check" size={18} aria-hidden="true" style={{ color: COLORS.green, marginTop: 3 }} /><span>{tip}</span>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
    </>
  );
}
