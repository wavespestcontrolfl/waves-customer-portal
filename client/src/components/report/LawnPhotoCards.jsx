import { COLORS, FONTS } from '../../theme-brand';
import Icon from '../Icon';
import { estimateInnerBox } from '../estimate/cardStyles';
import { SectionCard, SectionTitle, TEXT, BODY } from './photoReportCard';

// A staff-created lawn assessment as photo cards (owner 2026-12-24 "ok go"), in the
// quote page's own parts. Every word comes from the server (lawn-cards/page.js).
const LINE = { margin: 0, color: BODY, fontSize: 16, lineHeight: 1.55 };
const capitalized = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// Two photos sit side by side on a phone, and stack beside the words on a wider screen.
const LAYOUT_CSS = `
  .lawn-photo-card { display: grid; grid-template-columns: minmax(0, 1fr); overflow: hidden; }
  .lawn-photo-card__photos { position: relative; display: grid; gap: 3px; aspect-ratio: 4 / 3; }
  .lawn-photo-card__photos[data-count="2"] { grid-template-columns: 3fr 2fr; }
  .lawn-photo-card__photos img { display: block; width: 100%; height: 100%; min-height: 0; object-fit: cover; }
  .lawn-sod-steps { display: grid; gap: 10px; }
  @media (min-width: 641px) {
    .lawn-photo-card[data-photos="true"] { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
    .lawn-photo-card__photos { aspect-ratio: auto; min-height: 270px; }
    .lawn-photo-card__photos img { position: absolute; inset: 0; }
    .lawn-photo-card__photos[data-count="2"] { grid-template-columns: minmax(0, 1fr); grid-template-rows: 3fr 2fr; }
    .lawn-photo-card__photos > div { position: relative; overflow: hidden; }
    .lawn-sod-steps { grid-template-columns: repeat(auto-fit, minmax(0, 1fr)); grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); }
  }
  .lawn-photo-card__photos > div { min-height: 0; min-width: 0; }
  @media print { .lawn-photo-card { break-inside: avoid; } }
`;

function headlineFor(cards, firstName) {
  if (!cards.headline) return firstName ? `${firstName}, here is what we saw on your lawn` : 'Here is what we saw on your lawn';
  return firstName ? `${firstName}, ${cards.headline}` : capitalized(cards.headline);
}

export function LawnAssessmentHeader({ cards, firstName }) {
  return (
    <div className="report-header">
      <div className="section-eyebrow report-header-eyebrow">Your lawn assessment</div>
      <h1 className="sr-title report-header-title">{headlineFor(cards, firstName)}</h1>
      {cards.intro ? <p style={{ ...LINE, marginTop: 10 }}>{cards.intro}</p> : null}
      <p style={{ margin: '10px 0 0', color: TEXT, fontSize: 14, fontWeight: 600 }}>{cards.dated}</p>
    </div>
  );
}

function FindingCard({ finding, number, urls }) {
  const photos = (finding.photos || []).map((index) => urls[index]).filter(Boolean);
  return (
    <article className="lawn-photo-card" data-photos={photos.length > 0} data-glass="soft" style={estimateInnerBox({ padding: 0 })}>
      {photos.length ? (
        <div className="lawn-photo-card__photos" data-count={photos.length}>
          {photos.map((url, i) => (
            <div key={url}><img src={url} alt={`${finding.title}${photos.length > 1 ? `, photo ${i + 1} of ${photos.length}` : ''}`} /></div>
          ))}
          <span aria-hidden="true" style={{ position: 'absolute', top: 10, left: 10, width: 28, height: 28, borderRadius: 14, display: 'grid', placeItems: 'center', background: COLORS.yellow, color: TEXT, fontFamily: FONTS.heading, fontSize: 14, fontWeight: 700 }}>{number}</span>
        </div>
      ) : null}
      <div style={{ padding: '14px 16px 16px', display: 'grid', gap: 10, alignContent: 'start' }}>
        <h3 style={{ margin: 0, fontFamily: FONTS.heading, fontSize: 18, fontWeight: 700, lineHeight: 1.3, color: TEXT }}>{finding.title}</h3>
        <p style={LINE}>{finding.see}</p>
        <p style={LINE}><strong style={{ color: TEXT }}>What it could be:</strong> {finding.could_be}</p>
        {finding.visit ? (
          <p style={{ ...LINE, padding: '10px 12px', background: '#EEF6FB', borderLeft: `3px solid ${TEXT}`, borderRadius: 6 }}>
            <strong style={{ color: TEXT }}>On your first visit:</strong> {finding.visit}
          </p>
        ) : null}
      </div>
    </article>
  );
}

function SodCard({ sod }) {
  return (
    <SectionCard>
      <SectionTitle>What happens when, on new sod</SectionTitle>
      <p style={{ ...LINE, marginBottom: 12 }}>{sod.based_on}</p>
      <div className="lawn-sod-steps">
        {sod.steps.map((step) => (
          <div key={step.what} data-glass="soft" style={estimateInnerBox({ padding: '14px 16px' })}>
            <div style={{ fontSize: 14, color: BODY }}>{step.when}</div>
            <div style={{ margin: '2px 0 6px', fontFamily: FONTS.heading, fontSize: 17, fontWeight: 700, lineHeight: 1.25, color: TEXT }}>{step.what}</div>
            <p style={LINE}>{step.note}</p>
          </div>
        ))}
      </div>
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
          <div style={{ display: 'grid', gap: 14 }}>
            {cards.findings.map((finding, i) => <FindingCard key={finding.id} finding={finding} number={i + 1} urls={urls} />)}
          </div>
        ) : <p style={LINE}>{cards.healthy ? 'Nothing in these photos needs attention right now.' : 'Ask us what we saw in these photos.'}</p>}
      </SectionCard>
      {cards.sod ? <SodCard sod={cards.sod} /> : null}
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

// The customer's own live quote: its price, as the quote page shows it, and the way back to it.
// `preview` (staff): the link opens the estimate's own staff preview, which records no customer view.
export function LawnQuoteCard({ quote, preview = false }) {
  const price = Number(quote.per_visit).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (
    <SectionCard>
      <SectionTitle>Your lawn plan</SectionTitle>
      <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 32, lineHeight: 1.1, color: TEXT }}>
        ${price}<span style={{ fontSize: 16, fontWeight: 600, color: BODY }}> / application</span>
      </div>
      <p style={{ ...LINE, margin: '6px 0 14px' }}>{quote.visits} applications a year</p>
      <a href={`${quote.url}${preview ? '?adminPreview=1' : ''}`} data-glass-accent="" data-glass-size="primary" className="waves-focus-ring" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 48, padding: '0 16px', borderRadius: 10, background: COLORS.yellow, color: TEXT, fontFamily: FONTS.heading, fontSize: 16, fontWeight: 700, textDecoration: 'none' }}>
        See my quote and pick a time
      </a>
    </SectionCard>
  );
}
