import { useEffect, useState } from 'react';
import LawnReportCards from '../report/LawnReportCards';
import PestReportCards from '../report/PestReportCards';
import { DOC_EYEBROW } from '../../theme-doc';
import { COLORS, FONTS } from '../../theme-brand';

// The photo assessment staff put on this estimate, shown above the price (/data
// `photoAssessment`: the copy the estimate's last send froze). The cards are the
// ones the assessment's own report page uses, so the two never read differently.
// The estimate below holds the price and the calendar. SeePrice is the way to them from here.
const SECTIONS = {
  lawn: { title: 'Your lawn assessment', Cards: LawnReportCards },
  pest: { title: 'Your pest identification report', Cards: PestReportCards },
};

// The estimate page's price block. It is not on every state of the page (an accepted estimate has none).
export const PRICE_SECTION_ID = 'estimate-price-section';

function SeePrice() {
  const [hasPrice, setHasPrice] = useState(false);
  useEffect(() => { setHasPrice(Boolean(document.getElementById(PRICE_SECTION_ID))); }, []);
  if (!hasPrice) return null;
  const goToPrice = () => {
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    document.getElementById(PRICE_SECTION_ID)?.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' });
  };
  return (
    <button type="button" data-glass-accent="" data-glass-size="primary" onClick={goToPrice} style={{ width: '100%', minHeight: 52, margin: '10px 0 16px', border: 'none', borderRadius: 10, background: COLORS.yellow, color: COLORS.navy, fontFamily: FONTS.heading, fontSize: 17, fontWeight: 700, cursor: 'pointer' }}>
      See price and pick a time
    </button>
  );
}

// `hidePhotos`: the estimate already shows photos of this home (walkthrough photos), so the cards print without theirs.
export default function PhotoAssessmentSection({ assessment, hidePhotos = false }) {
  const section = SECTIONS[assessment?.type];
  if (!section || !assessment.report) return null;
  const { title, Cards } = section;
  return (
    <section aria-label={title} data-testid="estimate-photo-assessment">
      <div data-gt="eyebrow" style={DOC_EYEBROW}>{title}</div>
      {assessment.report.cards ? <SeePrice /> : null}
      <Cards report={assessment.report} hidePhotos={hidePhotos} />
    </section>
  );
}
