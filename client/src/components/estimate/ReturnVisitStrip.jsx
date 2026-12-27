import { COLORS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { scrollBehavior } from '../../lib/scrollMotion';
import { formatETDate } from '../../lib/timezone';
import { canonicalShareUrl, shareDocumentLink } from '../DocumentActionBar';
import { estimateCard } from './cardStyles';
import { KICKER_STYLE } from './EstimateHero';

export const ASK_SECTION_ID = 'estimate-ask-section';

// Focus lands on the Ask box itself (tabIndex -1), not its field: focusing the field
// would open the on-screen keyboard over a link that only says where the box is.
export function scrollToAskSection() {
  const el = document.getElementById(ASK_SECTION_ID);
  if (!el) return;
  el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  el.focus({ preventScroll: true });
}

const actionStyle = {
  background: 'none', border: 'none', padding: '6px 10px', fontSize: 14, fontWeight: 600,
  color: COLORS.glassNavy, textDecoration: 'underline', cursor: 'pointer',
};
const textStyle = { fontSize: 16, color: CUSTOMER_SURFACE.body, lineHeight: 1.5 };

// Estimate-level wording, never "you": a spouse or bookkeeper may open the shared link.
// An empty change list proves nothing (the server recognizes two kinds of change), so it
// never says "nothing changed".
function VisitSummary({ visitNumber, lastVisitAt, changes }) {
  const last = lastVisitAt ? new Date(lastVisitAt) : null;
  const lastDate = last && !Number.isNaN(last.getTime()) ? formatETDate(last, { month: 'long', day: 'numeric' }) : null;
  const named = Array.isArray(changes) ? changes.filter((c) => c?.label) : [];
  if (!named.length) {
    return (
      <div style={textStyle}>
        This is visit {visitNumber} to this estimate{lastDate ? ` (the last one was ${lastDate})` : ''} &mdash; the estimate below is current as of today.
      </div>
    );
  }
  return (
    <>
      <div style={textStyle}>
        This is visit {visitNumber} to this estimate &mdash; here&rsquo;s what&rsquo;s changed on it{lastDate ? ` since ${lastDate}` : ''}:
      </div>
      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 16, color: COLORS.glassNavy, lineHeight: 1.5 }}>
        {named.map((c, i) => <li key={`${c.kind}-${c.at || i}`}>{c.label}</li>)}
      </ul>
    </>
  );
}

// Shows from the second visit on. "Text this to someone" opens the customer's own share
// sheet or text draft, never a Waves message, and shares the plain page address, so a
// staff-preview or ?intent=accept marker never rides along. `showAsk` is false where the
// page has no Ask Waves box.
export function ReturnVisitStrip({ returnVisit, onAsk = scrollToAskSection, showAsk = true }) {
  if (!returnVisit || Number(returnVisit.visitNumber) < 2) return null;
  const share = async (e) => {
    e.preventDefault();
    await shareDocumentLink({ title: 'My Waves estimate', fallback: 'sms', skipWebShareInNativeShell: true });
  };
  return (
    <section data-glass="card" aria-label="Another look" style={{ ...estimateCard(), display: 'grid', gap: 8 }}>
      <div style={KICKER_STYLE}>Another look</div>
      <VisitSummary {...returnVisit} />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center' }}>
        <a href={`sms:?&body=${encodeURIComponent(canonicalShareUrl())}`} onClick={share} style={actionStyle}>Text this to someone</a>
        {showAsk ? <button type="button" onClick={onAsk} style={actionStyle}>Ask a question</button> : null}
      </div>
    </section>
  );
}
