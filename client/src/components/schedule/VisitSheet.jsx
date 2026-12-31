import { forwardRef } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '../ui/Button';
import { CloseButton } from '../ui/CloseButton';
import { UiSurface } from '../ui/UiSurface';
import { SheetHeader } from '../ui/Sheet';
import './visitSheet.css';

// The appointment host owns stacking and scrolling. A nested picker can
// render inside it or in a body portal, including on the field screen.
const VisitSheet = forwardRef(function VisitSheet(
  { title, subtitle, onClose, busy, action, back = false, className, children, ...dialogProps }, ref,
) {
  return (
    <UiSurface ref={ref} {...dialogProps} density="touch" role="dialog" aria-label={title}
      className={`ui-dialog visit-sheet visit-sheet-page fixed inset-0 ${className}`}>
      <SheetHeader className="visit-sheet-header sticky top-0 z-[1] gap-2">
        {back ? (
          <Button variant="ghost" onClick={onClose} disabled={busy} aria-label="Back" className="shrink-0"><ArrowLeft size={22} aria-hidden /></Button>
        ) : <div aria-hidden className="w-12 shrink-0" />}
        <div className="min-w-0 flex-1 text-center">
          <h2 className="font-semibold text-16 break-words">{title}</h2>
          {subtitle && <div className="break-words text-14 visit-sheet-muted">{subtitle}</div>}
        </div>
        {action || (back && <div aria-hidden className="w-12 shrink-0" />)}
        {!back && <CloseButton onClick={onClose} disabled={busy} className="shrink-0" />}
      </SheetHeader>
      {children}
    </UiSurface>
  );
});

export default VisitSheet;
