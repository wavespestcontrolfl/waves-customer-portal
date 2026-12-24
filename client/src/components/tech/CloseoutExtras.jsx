// client/src/components/tech/CloseoutExtras.jsx
// admin-ui-standard: v1
//
// The closeout's optional parts, always open at the end of the form (owner 2026-12-23): what the sheet puts here
// (promises, tip, blog post), then the estimate and the Wrap-up. `optional`: what else can stand here besides the
// Wrap-up; with none of it nothing shows.
import { CollapsibleWrapUp } from './FastCompleteSpeedParts';
import '../../styles/tech-workflow.css';

const NOTHING = [];

export default function CloseoutExtras({ wrapUp, optional = NOTHING, children }) {
  if (!wrapUp?.enabled && !optional.some(Boolean)) return null;
  return <>{children}<CollapsibleWrapUp wrapUp={wrapUp} /></>;
}
