// Clean full-screen Driveway Present Mode: lets a tech hand their iPhone/iPad to the homeowner
// to review the live customer estimate (diagram + whole-home pricing + card-on-file signing, zero staff margins).
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAdminPortalShellClass } from '../../tech/fieldPortal';
import { Button, cn } from '../../ui';

export default function DrivewayPresentModal({ open, estimateToken, address, onClose }) {
  const [confirmExit, setConfirmExit] = useState(false);
  const shellClass = useAdminPortalShellClass();
  useEffect(() => { if (!open) setConfirmExit(false); }, [open]);
  if (!open || !estimateToken) return null;
  const href = `/estimate/${encodeURIComponent(estimateToken)}`;
  // On body: iOS paints a fixed overlay inside the page's scroll area under the phone's top and tab bars.
  return createPortal(
    <div data-testid="driveway-present-modal" role="dialog" aria-modal="true" aria-label="Customer Estimate Presentation" className={cn(shellClass, 'fixed inset-0 z-[130] flex flex-col bg-white')}>
      <div className="flex items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50 px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <div className="min-w-0">
          <div className="text-14 font-semibold text-zinc-900 truncate">Waves Pest Control · Customer View</div>
          {address ? <div className="text-14 text-zinc-600 truncate">{address}</div> : null}
        </div>
        <div className="flex items-center gap-2">
          <a href={href} target="_blank" rel="noopener noreferrer" className="px-2.5 py-1 text-14 rounded-xs border-hairline border-zinc-300 text-zinc-700 bg-white no-underline">Open Full Tab</a>
          {confirmExit
            ? <Button density="comfortable" onClick={() => { setConfirmExit(false); onClose?.(); }}>Confirm Staff Return</Button>
            : <Button variant="ghost" density="comfortable" onClick={() => setConfirmExit(true)}>Staff Exit</Button>}
        </div>
      </div>
      <iframe title="Customer Exclusion Estimate" src={href} className="w-full flex-1 border-0 bg-white" />
    </div>,
    document.body,
  );
}
