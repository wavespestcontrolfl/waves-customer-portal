// admin-ui-standard: v1
// Clean full-screen Driveway Present Mode: lets a tech hand their iPhone/iPad to the homeowner
// to review the live customer estimate (diagram + whole-home pricing + card-on-file signing, zero staff margins).
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAdminPortalShellClass } from '../../tech/fieldPortal';
import { Button, UiSurface, buttonStyles, cn } from '../../ui';

export default function DrivewayPresentModal({ open, estimateToken, address, onClose }) {
  const [confirmExit, setConfirmExit] = useState(false);
  const shellClass = useAdminPortalShellClass();
  useEffect(() => { if (!open) setConfirmExit(false); }, [open]);
  if (!open || !estimateToken) return null;
  const href = `/estimate/${encodeURIComponent(estimateToken)}`;
  // On body: iOS paints a fixed overlay inside the page's scroll area under the phone's top and tab bars.
  return createPortal(
    <UiSurface density="comfortable" data-testid="driveway-present-modal" role="dialog" aria-modal="true" aria-label="Customer Estimate Presentation" className={cn(shellClass, 'fixed inset-0 z-[130] flex flex-col bg-white')}>
      <div className="flex items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50 px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <div className="min-w-0">
          <div className="text-14 font-semibold text-zinc-900 truncate">Waves Pest Control</div>
          {address ? <div className="text-14 text-zinc-600 truncate">{address}</div> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <a href={href} target="_blank" rel="noopener noreferrer" className={buttonStyles({ variant: 'row', density: 'comfortable', className: 'no-underline' })}>Full Tab</a>
          {confirmExit
            ? <Button onClick={() => { setConfirmExit(false); onClose?.(); }}>Confirm Exit</Button>
            : <Button variant="row" onClick={() => setConfirmExit(true)}>Staff Exit</Button>}
        </div>
      </div>
      <iframe title="Customer Exclusion Estimate" src={href} className="w-full flex-1 border-0 bg-white" />
    </UiSurface>,
    document.body,
  );
}
