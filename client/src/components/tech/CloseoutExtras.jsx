// client/src/components/tech/CloseoutExtras.jsx
// admin-ui-standard: v1
//
// The closeout's optional parts, always open at the end of the form (owner 2026-12-23): what the sheet puts here
// (promises, tip, blog post), then the estimate and the Wrap-up. `optional`: what else can stand here besides the
// Wrap-up. The clip for a social video leads them (SocialClipSection decides whether it shows).
import { CollapsibleWrapUp } from './FastCompleteSpeedParts';
import { BackdatedCloseout } from './FastCompleteWrapUp';
import SocialClipSection from './SocialClipSection';
import '../../styles/tech-workflow.css';

const NOTHING = [];

// `backdateAlone`: the backdated closeout of a sheet whose Wrap-up section is off (the section has the box itself).
export default function CloseoutExtras({ wrapUp, optional = NOTHING, clip, backdateAlone, children }) {
  return (
    <>
      {clip?.service?.id && <SocialClipSection key={clip.service.id} serviceId={clip.service.id} request={clip.request} locked={clip.locked} />}
      {(wrapUp?.enabled || optional.some(Boolean)) && <>{children}<CollapsibleWrapUp wrapUp={wrapUp} /></>}
      {backdateAlone && <BackdatedCloseout backdate={backdateAlone} />}
    </>
  );
}
