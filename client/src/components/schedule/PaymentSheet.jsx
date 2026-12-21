// admin-ui-standard: v1
import { forwardRef } from 'react';
import { useAdminPortalShellClass } from '../tech/fieldPortal';
import VisitSheet from './VisitSheet';

// The chooser stays mounted under its tender so Back returns to the same checkout.
export const PaymentSheet = forwardRef(function PaymentSheet(
  { desktopVisible, stackedOverSheet, back, children, ...props }, ref,
) {
  const shellClass = useAdminPortalShellClass();
  const chooserLayer = stackedOverSheet ? 'z-[1020]' : 'z-[110]';
  const tenderLayer = stackedOverSheet ? 'z-[1025]' : 'z-[115]';
  return (
    <VisitSheet ref={ref} {...props} back={back} aria-modal="true"
      className={`${shellClass} ${back ? tenderLayer : chooserLayer} overflow-y-auto ${desktopVisible ? '' : 'md:hidden'}`}>
      <div className="mx-auto max-w-[560px] px-4 pt-5 pb-[calc(140px+env(safe-area-inset-bottom,0px))] space-y-4 [overflow-wrap:anywhere]">
        {children}
      </div>
    </VisitSheet>
  );
});

export function PaymentTotal({ label = 'Invoice total', amount, children }) {
  return (
    <div className="visit-sheet-panel p-4 text-center space-y-1">
      <div className="visit-sheet-muted text-14 font-medium">{label}</div>
      <div className="u-nums font-semibold text-[clamp(24px,9vw,40px)] leading-tight">{amount}</div>
      {children && <div className="text-14 visit-sheet-muted">{children}</div>}
    </div>
  );
}
