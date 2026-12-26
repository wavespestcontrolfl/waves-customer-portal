// Tests only: the Leads list for a business with no estimates, so a test of leads does not have to answer for them.
import { LeadsSection as Section } from "../LeadsTabs";

const NONE = [];
const no = () => null;
export const NO_ESTIMATES = {
  on: {}, found: NONE, estimates: NONE, typed: { list: "all" }, loaded: true, saves: 0, held: false, blank: false, truncated: false, failed: false, selectedLeadId: null, above: null,
  canWin: () => false, canLose: () => false, price: no, source: no, problem: no, buttons: () => ({}), outcomes: no, renderEstimate: no,
  openHistory: no, reload: no,
};
export const LeadsSection = (props) => <Section desk={NO_ESTIMATES} {...props} />;
