import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useModalFocus from '../../hooks/useModalFocus';
import { CloseButton } from './CloseButton';
import { cn } from './cn';
import { useUiDensity } from './UiSurface';

const DialogContext = createContext(null);

// The bottom 140 px of an upright phone sit under Safari's toolbar and the tab bar (owner rule
// 2026-12-02). A dialog that fills the phone keeps its last buttons above them: the footer carries
// the space, or the body when nothing follows it (owner 2026-12-21: one shared fix, not a class on
// every dialog). Sheet.jsx carries the same two classes.
const PHONE_SAFE_BOTTOM = 'max-md:portrait:pb-[140px]';
const PHONE_SAFE_BOTTOM_LAST = 'max-md:portrait:last:pb-[140px]';

// Hand-rolled modal. If focus-trap edge cases accumulate, swap the root
// for @radix-ui/react-dialog (see DECISIONS.md 2026-04-18 entry on primitives).
export function Dialog({
  open,
  onClose,
  children,
  size = 'md',
  layer = 120,
  className,
  style,
  'aria-label': ariaLabel,
}) {
  const panelRef = useModalFocus(open, onClose);
  const density = useUiDensity();
  const titleId = useId();
  // aria-labelledby must reference an element that actually exists. Some
  // dialogs (e.g. bare confirmation prompts) render only a DialogBody, so
  // the ID is only wired up once a DialogTitle registers itself — otherwise
  // screen readers announce a dialog with a dangling label reference.
  // Callers without a title can pass an explicit aria-label instead.
  const [registeredTitleId, setRegisteredTitleId] = useState();
  const registerTitle = useCallback((id) => {
    setRegisteredTitleId(id);
    return () => setRegisteredTitleId((current) => current === id ? undefined : current);
  }, []);

  useLockBodyScroll(Boolean(open));

  if (!open) return null;

  // `sm` dialogs are short confirmation prompts and stay a centered card at
  // every width. `md`/`lg` carry real content, so below the `md` breakpoint
  // they fill the phone viewport (the same treatment the completion sheet
  // gets). Only `max-md:` classes are added for that — the ≥768px classes
  // are unchanged, so a caller's own `className` sizing (e.g. the customer
  // preview's `h-[calc(100dvh-2rem)] max-w-6xl`) still wins on desktop.
  const isCompact = size === 'sm';
  const sizeClass =
    size === 'sm' ? 'ui-dialog-compact max-w-md' : size === 'lg' ? 'max-w-3xl' : 'max-w-xl';
  const mobileFullScreenClass = isCompact
    ? ''
    : cn(
        'max-md:h-full max-md:max-w-none max-md:rounded-none max-md:box-border',
        // The overlay's safe-area padding is zeroed below `md`, so the panel
        // carries the insets itself (all four sides — landscape notches too).
        'max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)]',
        'max-md:pl-[env(safe-area-inset-left)] max-md:pr-[env(safe-area-inset-right)]',
      );

  return createPortal(
    <div
      className={cn(
        // The default layer (120) sits decisively above ALL shell chrome —
        // mobile header (90), tab bar (95), sidebar backdrop (99), sidebar
        // (100) — and above the C360 estimates panel (110). At the old z-[100]
        // the overlay TIED the sidebar and only won by portal DOM order.
        // Palette/notification popovers (9998/9999) still deliberately beat
        // modals. A dialog opened from INSIDE a higher fixed overlay passes
        // `layer`, mirroring Sheet — otherwise it paints beneath the overlay
        // that opened it.
        'ui-dialog fixed inset-0 flex items-center justify-center p-4',
        // `!` beats the inline safe-area padding below; that padding stays for
        // every card layout (compact dialogs, and content dialogs from `md` up).
        !isCompact && 'max-md:!p-0',
      )}
      role="dialog"
      data-ui-density={density}
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={!ariaLabel ? registeredTitleId : undefined}
      // The dialog is portaled to <body>, but React still bubbles its
      // synthetic events through the REACT tree — so a click inside it would
      // reach whatever opened it (a row's onClick, an overlay's onClose).
      // A modal owns its clicks: stop them at the boundary.
      onClick={(e) => e.stopPropagation()}
      style={{
        paddingTop: 'max(16px, env(safe-area-inset-top, 0px))',
        paddingRight: 'max(16px, env(safe-area-inset-right, 0px))',
        paddingBottom: 'max(16px, env(safe-area-inset-bottom, 0px))',
        paddingLeft: 'max(16px, env(safe-area-inset-left, 0px))',
        ...style,
        // Stacking is owned by `layer`, never by a caller's style.zIndex.
        zIndex: layer,
      }}
    >
      <div
        className="absolute inset-0 bg-zinc-900/30"
        onClick={onClose}
      />
      <div
        ref={panelRef}
        data-modal-panel="true"
        tabIndex={-1}
        className={cn(
          'relative w-full bg-white rounded-md border-hairline border-zinc-200',
          'outline-none max-h-full flex flex-col',
          // Keep direct-child <form> wrappers inside the flex column scroll chain
          // so DialogBody scrolls and DialogFooter stays reachable on phones/laptops.
          '[&>form]:flex [&>form]:flex-col [&>form]:min-h-0 [&>form]:max-h-full',
          sizeClass,
          mobileFullScreenClass,
          className
        )}
      >
        <DialogContext.Provider value={{ titleId, registerTitle, fillsPhone: !isCompact }}>
          {children}
        </DialogContext.Provider>
      </div>
    </div>,
    document.body
  );
}

// `onClose` puts the X at the right of the title.
export function DialogHeader({ className, onClose, closeDisabled, children, ...rest }) {
  return (
    <div
      className={cn(
        'px-5 border-b border-hairline border-zinc-200 shrink-0',
        onClose ? 'py-2 flex items-center justify-between gap-3' : 'py-4',
        className
      )}
      {...rest}
    >
      {onClose ? <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</div> : children}
      {onClose && <CloseButton onClick={onClose} disabled={closeDisabled} />}
    </div>
  );
}

export function DialogTitle({ id, className, children, ...rest }) {
  const context = useContext(DialogContext);
  const resolvedId = id || context?.titleId;
  const registerTitle = context?.registerTitle;
  // Register the rendered ID, including a caller's custom ID. Depending on
  // the stable callback avoids rerunning registration on a parent render.
  useEffect(
    () => registerTitle?.(resolvedId),
    [registerTitle, resolvedId],
  );
  return (
    <h2
      id={resolvedId}
      className={cn('ui-dialog-title text-18 font-medium tracking-tight text-zinc-900', className)}
      {...rest}
    >
      {children}
    </h2>
  );
}

export function DialogBody({ className, children, ...rest }) {
  const context = useContext(DialogContext);
  return (
    <div className={cn('p-5 min-h-0 overflow-y-auto overscroll-contain', context?.fillsPhone && PHONE_SAFE_BOTTOM_LAST, className)} {...rest}>
      {children}
    </div>
  );
}

export function DialogFooter({ className, children, ...rest }) {
  const context = useContext(DialogContext);
  return (
    <div
      className={cn(
        'ui-dialog-footer px-5 py-3 border-t border-hairline border-zinc-200 flex flex-wrap justify-end gap-2 shrink-0',
        context?.fillsPhone && PHONE_SAFE_BOTTOM,
        className
      )}
      {...rest}
    >
      {children}
    </div>
  );
}
