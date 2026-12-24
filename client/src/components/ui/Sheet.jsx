import React from 'react';
import { createPortal } from 'react-dom';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useModalFocus from '../../hooks/useModalFocus';
import useSwipeDownToClose from '../../hooks/useSwipeDownToClose';
import { cn } from './cn';
import { useUiDensity } from './UiSurface';

// A Sheet always fills a phone, so its footer, or its body when nothing follows it, keeps the last
// buttons above the bottom 140 px that Safari's toolbar and the tab bar cover (same as Dialog.jsx).
const PHONE_SAFE_BOTTOM = 'max-md:portrait:pb-[140px]';
const PHONE_SAFE_BOTTOM_LAST = 'max-md:portrait:last:pb-[140px]';

// Right-side panel for focused tasks, including customer messaging.
// Same focus-trap strategy as Dialog — swap root for Radix if needed.
// swipeToClose is only for sheets that hold nothing unsaved: a pull down closes one without asking.
export function Sheet({ open, onClose, children, width = 'md', className, ariaLabel = 'Details', layer = 120, keepMounted = false, swipeToClose = false }) {
  const panelRef = useModalFocus(open, onClose);
  const density = useUiDensity();

  useLockBodyScroll(Boolean(open));
  useSwipeDownToClose(panelRef, Boolean(open && swipeToClose), onClose);

  if (!open && !keepMounted) return null;

  const widthClass =
    width === 'sm' ? 'max-w-md' : width === 'lg' ? 'max-w-2xl' : 'max-w-xl';

  return createPortal(
    <div
      // z-[120] sits decisively above ALL shell chrome — mobile header (90),
      // tab bar (95), sidebar backdrop (99), sidebar (100) — and above the
      // C360 estimates panel (110). At the old z-[100] the overlay TIED the
      // sidebar and only won by portal DOM order. Palette/notification
      // popovers (9998/9999) still deliberately beat modals.
      className="ui-dialog fixed inset-0"
      style={{ zIndex: layer }}
      hidden={!open}
      role="dialog"
      data-ui-density={density}
      aria-modal="true"
      aria-label={ariaLabel}
      // Portal events follow the React tree. Like Dialog, a Sheet owns
      // its clicks, including its backdrop, without activating its opener.
      onClick={(event) => event.stopPropagation()}
    >
      <div className="absolute inset-0 bg-zinc-900/30" onClick={onClose} />
      <div
        ref={panelRef}
        tabIndex={-1}
        style={{
          height: '100dvh',
          maxHeight: '100dvh',
          paddingTop: 'env(safe-area-inset-top, 0px)',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
        className={cn(
          'absolute top-0 right-0 w-full bg-white box-border',
          'border-l border-hairline border-zinc-200',
          'outline-none flex flex-col',
          widthClass,
          className
        )}
      >
        {swipeToClose && (
          // The stop menu's bar: it means this pulls down to close. Phones only.
          <span aria-hidden="true" data-testid="sheet-swipe-bar" className="md:hidden mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-[var(--border-strong)]" />
        )}
        {children}
      </div>
    </div>,
    document.body
  );
}

export function SheetHeader({ className, children, ...rest }) {
  return (
    <div
      className={cn(
        'px-5 py-4 border-b border-hairline border-zinc-200 flex items-center justify-between shrink-0',
        className
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export function SheetBody({ className, children, ...rest }) {
  return (
    <div className={cn('flex-1 overflow-y-auto p-5', PHONE_SAFE_BOTTOM_LAST, className)} {...rest}>
      {children}
    </div>
  );
}

export function SheetFooter({ className, children, ...rest }) {
  return (
    <div
      className={cn(
        'ui-dialog-footer px-5 py-3 border-t border-hairline border-zinc-200 flex flex-wrap justify-end gap-2 shrink-0',
        PHONE_SAFE_BOTTOM,
        className
      )}
      {...rest}
    >
      {children}
    </div>
  );
}
