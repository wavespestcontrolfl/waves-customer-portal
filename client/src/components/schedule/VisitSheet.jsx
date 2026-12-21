import { forwardRef } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { Button } from '../ui/Button';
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
        <Button variant="ghost" onClick={onClose} disabled={busy} aria-label={back ? 'Back' : 'Close'} className="shrink-0">
          {back ? <ArrowLeft size={22} aria-hidden /> : <X size={22} aria-hidden />}
        </Button>
        <div className="min-w-0 flex-1 text-center">
          <h2 className="font-semibold text-16 break-words">{title}</h2>
          {subtitle && <div className="break-words text-14 visit-sheet-muted">{subtitle}</div>}
        </div>
        {action || <div aria-hidden className="w-12 shrink-0" />}
      </SheetHeader>
      {children}
    </UiSurface>
  );
});

export default VisitSheet;
