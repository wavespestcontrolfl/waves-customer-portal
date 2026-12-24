import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { CalendarDays, ClipboardList, Link2, MessageSquare, Navigation, Phone, UserRound, XCircle } from 'lucide-react';
import { Button, UiSurface } from '../ui';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useSwipeDownToClose from '../../hooks/useSwipeDownToClose';
import { callViaBridge } from '../admin/CallBridgeLink';
import { customerMessageHref, stopPhone } from './customerMessageHref';
import LinkCode from '../admin/LinkCode';
import { ReviewTextCompose, useReviewTextOn } from '../tech/ReviewTextPanel';
import { Sheet, SheetBody } from '../ui/Sheet';
import useLinkLibrary from '../../hooks/useLinkLibrary';
import { codeTitle, visitLinkForCode } from '../../lib/quickLinkCodes';
import InlineTechPicker from './InlineTechPicker';
import { callFromTechLine } from './techLineCall';
import { stopSubtitle } from './timeWindow';
import { cancelPermissionsFor, canRescheduleVisit } from './visitActions';

// A row acts only on a press that began inside the open menu after it settled, so the long-press finger or a quick
// second tap on ⋯ never lands on a row. Keyboard presses (click detail 0) act at once.
export const MENU_SETTLE_MS = 350;

const rowClass = 'flex items-center gap-3 w-full min-h-12 text-left px-3 py-2 text-14 font-medium text-[color:var(--waves-ocean)] border-0 no-underline rounded-[10px] hover:bg-surface-hover aria-expanded:bg-[var(--waves-ice)] u-focus-ring';
const iconProps = { size: 18, strokeWidth: 1.8, className: 'shrink-0', 'aria-hidden': true };
// Quick links make a link for this visit's customer: Text opens the message sheet with it in the draft
// (useStopQuickLinks), Code shows it for the customer to scan. A technician has Text only once the server says it is on.
const REVIEW_REQUEST = 'review_request';
const QUICK_LINKS = [
  { kind: 'pay_balance', label: 'Pay balance link' },
  { kind: REVIEW_REQUEST, label: 'Review request' },
  { kind: 'service_report', label: 'Service report link' },
  { kind: 'prep_guide', label: 'Visit prep guide' },
];
const pendingLabel = (kind, label) => (kind === REVIEW_REQUEST ? 'Getting review link…' : `Getting ${label.toLowerCase()}…`);

// Review requests send by SMS only (owner ruling 2026-12-21): tapping Review request mints the personal link
// straight into the message draft with no Email/Both sub-chooser.
function QuickLinksGroup({ service, office, href, settled, onQuickLink, linkPending, linkError, linkNotice, onAllLinks }) {
  const [code, setCode] = useState(null);
  const [texting, setTexting] = useState(false);
  const canTextReview = useReviewTextOn(code?.key === REVIEW_REQUEST);
  const closeCode = () => { setCode(null); setTexting(false); };
  const { techLinkTextsEnabled } = useLinkLibrary(!office);
  const linkTexts = office || techLinkTextsEnabled;
  return (
    <div role="group" aria-labelledby="stop-menu-quick-links" className="rounded-[14px] bg-[var(--surface-primary)] p-3">
      <div id="stop-menu-quick-links" className="pb-1 pl-1 text-14 font-semibold">Quick links</div>
      {QUICK_LINKS.map(({ kind, label }) => {
        const showCode = (event) => { if (settled(event)) setCode({ key: kind, name: label }); };
        const text = (event) => { if (settled(event)) onQuickLink(service, kind, kind === REVIEW_REQUEST ? 'sms' : undefined); };
        return (
          <div key={kind} className="flex items-center gap-2 pl-1 py-1">
            <span className="min-w-0 flex-1 text-14 font-medium">{linkPending === kind ? pendingLabel(kind, label) : label}</span>
            {linkTexts && (
              <Button className="shrink-0" disabled={Boolean(linkPending)} onClick={text}
                aria-label={linkPending === kind ? pendingLabel(kind, label) : `Text ${label}`}>Text</Button>
            )}
            <Button className="shrink-0" disabled={Boolean(linkPending)} aria-label={`Code ${label}`} onClick={showCode}>Code</Button>
          </div>
        );
      })}
      <Link to={href} className={rowClass} onClick={onAllLinks}>
        <Link2 {...iconProps} />
        All quick links{' '}
        <span className="ml-auto text-14 font-normal text-ink-secondary">in Messages</span>
      </Link>
      {linkNotice && <div role="status" className="px-3 py-2 text-14 text-ink-primary">{linkNotice}</div>}
      {linkError && <div role="alert" className="px-3 py-2 text-14 text-alert-fg">{linkError}</div>}
      {/* The customer looks at this screen, so it covers the menu and the schedule. */}
      <Sheet open={Boolean(code)} onClose={closeCode} layer={10000} className="!max-w-none" ariaLabel={texting ? 'Text review link' : 'Code to scan'}>
        <SheetBody>
          <Button variant="ghost" className="mb-4" onClick={texting ? () => setTexting(false) : closeCode}>Back</Button>
          {code && texting && <ReviewTextCompose visitId={service.id} onShowCode={() => setTexting(false)} onDone={closeCode} />}
          {code && !texting && <LinkCode name={codeTitle(code)} getUrl={() => visitLinkForCode(service, code.key)} branded={code.key === REVIEW_REQUEST} />}
          {code?.key === REVIEW_REQUEST && !texting && canTextReview && (
            <Button variant="primary" className="mt-4 w-full" onClick={() => setTexting(true)}>Text the link</Button>
          )}
        </SheetBody>
      </Sheet>
    </div>
  );
}

// The two choices that can change a stop require a separate, deliberate press.
function DayStopActions({ actions, rowAction, settled, settledSince, onClose }) {
  const [panel, setPanel] = useState(null);
  const revealedAt = useRef(0);
  if (!actions) return null;
  const { visit, technicians, onEnRoute, onProtocol, onRefresh, tools = [] } = actions;
  const toggle = (key) => (event) => {
    if (!settled(event)) return;
    revealedAt.current = Date.now();
    setPanel(panel === key ? null : key);
  };
  const guardChoice = (event) => {
    if (!settledSince(event, revealedAt.current)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  return (
    <div role="group" aria-label="Visit tools" className="rounded-[14px] bg-[var(--surface-primary)] p-1" onClickCapture={panel ? guardChoice : undefined}>
      <button type="button" className={rowClass} onClick={rowAction(() => onProtocol(visit))}>
        <ClipboardList {...iconProps} /> Protocol
      </button>
      {tools.map(({ label, Icon, onOpen }) => (
        <button key={label} type="button" className={rowClass} onClick={rowAction(onOpen)}>
          <Icon {...iconProps} /> {label}
        </button>
      ))}
      {technicians.length > 0 && (
        <button type="button" className={rowClass} aria-expanded={panel === 'tech'} onClick={toggle('tech')}>
          <UserRound {...iconProps} /> Technician
          <span className="ml-auto min-w-0 text-right text-ink-secondary font-normal">{visit.technicianName}</span>
        </button>
      )}
      {panel === 'tech' && technicians.length > 0 && (
        <div className="mx-2 [&_button]:min-h-12 [&_button]:text-14 [&_span]:text-14">
          <InlineTechPicker embedded serviceId={visit.id} currentTechId={visit.technicianId}
            technicians={technicians} onAssigned={onRefresh} onClose={onClose} />
        </div>
      )}
      {onEnRoute && (
        <button type="button" className={rowClass} aria-expanded={panel === 'route'} onClick={toggle('route')}>
          <Navigation {...iconProps} /> En route
        </button>
      )}
      {panel === 'route' && onEnRoute && (
        <Button className="w-full mt-2 !min-h-12" onClick={rowAction(() => onEnRoute(visit))}>
          Mark en route
        </Button>
      )}
    </div>
  );
}

// The phone stop menu is open while service is set. A technician's
// day actions carry no technician list, so the page offers them no reassignment.
// Review email, reassignment and en route each require a separate choice. The page closes the menu after a link is made.
// Pulling the menu down closes it; the bar is also the way out for a tap, a keyboard or a screen reader.
export default function QuickActionMenu({ service, office, dayActions, onMessage, onQuickLink, linkPending, linkError, linkNotice, onReschedule, onCancel, onClose }) {
  const openedAt = useRef(0);
  const pressStartedAt = useRef(0);
  const dialogRef = useModalFocus(Boolean(service), onClose);
  useLockBodyScroll(Boolean(service));
  useSwipeDownToClose(dialogRef, Boolean(service), onClose);
  useEffect(() => {
    openedAt.current = Date.now();
    pressStartedAt.current = 0;
  }, [service]);
  if (!service) return null;

  const name = String(service.customerName || '').trim();
  const phone = stopPhone(service);
  const subtitle = stopSubtitle(service);
  const showMessage = Boolean(customerMessageHref(service, { requireCustomerId: !office }));
  const allLinksHref = customerMessageHref(service, { requireCustomerId: true });
  const showReschedule = Boolean(office && canRescheduleVisit(service));
  const { canCancelVisit } = cancelPermissionsFor(service, office);

  const settledSince = (event, since) => event.detail === 0 || pressStartedAt.current - since >= MENU_SETTLE_MS;
  const settled = (event) => settledSince(event, openedAt.current);
  const rowAction = (run) => (event) => {
    if (!settled(event)) {
      event.preventDefault();
      return;
    }
    onClose();
    if (run) run();
  };

  return createPortal(
    <div onPointerDown={() => { pressStartedAt.current = Date.now(); }}>
      <div
        aria-hidden
        data-testid="stop-menu-backdrop"
        className="fixed inset-0 bg-black/30 z-[9998]"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (pressStartedAt.current) onClose();
        }}
      />
      <UiSurface
        density="touch"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={name ? `Actions for ${name}` : 'Stop actions'}
        className="admin-shell-v2 fixed bottom-0 inset-x-0 mx-auto w-full max-w-xl max-h-[85dvh] overflow-y-auto overscroll-contain rounded-t-[14px] bg-[var(--surface-page)] text-[color:var(--text-primary)] px-4 space-y-3 z-[9999] transition-transform duration-150 motion-reduce:transition-none [overflow-wrap:anywhere]"
        style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
      >
        <header>
          <button type="button" aria-label="Close" className="mx-auto flex h-11 w-24 items-center justify-center rounded-[10px] border-0 bg-transparent u-focus-ring" onClick={onClose}>
            <span aria-hidden="true" className="w-10 h-1 rounded-full bg-[var(--border-strong)]" />
          </button>
          <div className="text-18 font-semibold">{name || 'Appointment'}</div>
          {subtitle && <div className="mt-1 text-14 text-ink-secondary">{subtitle}</div>}
        </header>
        <div className="flex gap-2 empty:hidden [&>*]:flex-1 [&>*]:!min-h-12">
          {showMessage && (
            <Button onClick={rowAction(() => onMessage(service))}>
              <MessageSquare {...iconProps} /> Message
            </Button>
          )}
          {phone && (office ? (
            // The bridge still asks for confirmation before placing a call.
            <Button onClick={rowAction(() => setTimeout(() => callViaBridge(phone, name, undefined, service.customerId), 0))}>
              <Phone {...iconProps} /> Call
            </Button>
          ) : (
            <Button onClick={rowAction(() => setTimeout(() => callFromTechLine(service, phone, name), 0))}>
              <Phone {...iconProps} /> Call
            </Button>
          ))}
        </div>
        <DayStopActions key={dayActions?.visit.id} actions={dayActions} onClose={onClose}
          rowAction={rowAction} settled={settled} settledSince={settledSince} />
        {allLinksHref && (
          <QuickLinksGroup
            service={service} office={office}
            href={allLinksHref}
            settled={settled}
            onQuickLink={onQuickLink}
            linkPending={linkPending}
            linkError={linkError}
            linkNotice={linkNotice}
            onAllLinks={rowAction()}
          />
        )}
        {showReschedule && (
          <Button className="w-full !min-h-12" onClick={rowAction(() => onReschedule(service))}>
            <CalendarDays {...iconProps} /> Reschedule
          </Button>
        )}
        {canCancelVisit && (
          <Button variant="ghost" className="w-full" onClick={rowAction(() => onCancel(service))}>
            <XCircle {...iconProps} /> Cancel appointment
          </Button>
        )}
      </UiSurface>
    </div>,
    document.body,
  );
}
