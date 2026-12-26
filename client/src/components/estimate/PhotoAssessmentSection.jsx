import LawnReportCards from '../report/LawnReportCards';
import PestReportCards from '../report/PestReportCards';
import { DOC_EYEBROW } from '../../theme-doc';

// The photo assessment staff put on this estimate, shown above the price (/data
// `photoAssessment`: the copy the estimate's last send froze). The cards are the
// ones the assessment's own report page uses, so the two never read differently.
// No price and no call to action here: the estimate below is both.
const SECTIONS = {
  lawn: { title: 'Your lawn assessment', Cards: LawnReportCards },
  pest: { title: 'Your pest identification report', Cards: PestReportCards },
};

// `hidePhotos`: the estimate already shows photos of this home (walkthrough photos), so the cards print without theirs.
export default function PhotoAssessmentSection({ assessment, hidePhotos = false }) {
  const section = SECTIONS[assessment?.type];
  if (!section || !assessment.report) return null;
  const { title, Cards } = section;
  return (
    <section aria-label={title} data-testid="estimate-photo-assessment">
      <div data-gt="eyebrow" style={DOC_EYEBROW}>{title}</div>
      <Cards report={assessment.report} hidePhotos={hidePhotos} />
    </section>
  );
}
