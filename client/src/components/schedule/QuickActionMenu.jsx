import { Fragment, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { CalendarDays, ClipboardList, CreditCard, FileText, Link2, MessageSquare, Navigation, Phone, Star, UserRound, XCircle } from 'lucide-react';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { callViaBridge } from '../admin/CallBridgeLink';
import { LINK_CHANNELS } from '../../lib/composerLinks';
import { customerMessageHref, stopPhone } from './customerMessageHref';
import InlineTechPicker from './InlineTechPicker';
import { stopSubtitle } from './timeWindow';
import { cancelPermissionsFor, canRescheduleVisit } from './visitActions';

// A row acts only on a press that began inside the open menu after it settled, so the long-press finger or a quick
// second tap on ⋯ never lands on a row. Keyboard presses (click detail 0) act at once.
export const MENU_SETTLE_MS = 350;

const rowClass = 'flex items-center gap-3 w-full min-h-[48px] text-left px-4 py-3 text-14 text-zinc-900 bg-white border-0 no-underline hover:bg-zinc-50 active:bg-zinc-100 u-focus-ring';
const iconProps = { size: 18, strokeWidth: 1.5, className: 'text-zinc-500', 'aria-hidden': true };
// Office Quick links: each one mints a link for this visit's customer and opens the message sheet with it in the
// draft (useStopQuickLinks). The /customer-link route is office-only.
const QUICK_LINKS = [
  { kind: 'pay_balance', label: 'Pay balance link', Icon: CreditCard },
  { kind: 'review_request', label: 'Review request', Icon: Star, channels: true },
  { kind: 'service_report', label: 'Service report link', Icon: FileText },
  { kind: 'prep_guide', label: 'Visit prep guide', Icon: ClipboardList },
];
const pendingLabel = (label, channel) => {
  if (channel === 'email') return 'Sending review email…';
  return channel ? 'Getting review link…' : `Getting ${label.toLowerCase()}…`;
};

// Review request asks Text / Email / Both first (owner ruling 2026-09-03), as Communications' Insert Link does. Those
// rows settle from when they appear, like the menu itself; Email sends the review email at once, and its row says so.
function QuickLinksGroup({ service, href, settled, settledSince, onQuickLink, linkPending, linkError, linkNotice, onAllLinks }) {
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [channel, setChannel] = useState(null);
  const channelsOpenedAt = useRef(0);
  const pick = (kind, value) => {
    setChannel(value);
    setChannelsOpen(false);
    onQuickLink(service, kind, value);
  };
  return (
    <div role="group" aria-labelledby="stop-menu-quick-links" className="border-0 border-t-hairline border-b-hairline border-solid border-zinc-200">
      <div id="stop-menu-quick-links" className="px-4 pt-3 pb-1 text-14 font-medium text-zinc-500">Quick links</div>
      {QUICK_LINKS.map(({ kind, label, Icon, channels }) => (
        <Fragment key={kind}>
          <button
            type="button"
            className={`${rowClass} disabled:text-zinc-500`}
            disabled={Boolean(linkPending)}
            aria-expanded={channels ? channelsOpen : undefined}
            onClick={(event) => {
              if (!settled(event)) return;
              if (!channels) {
                pick(kind);
                return;
              }
              channelsOpenedAt.current = Date.now();
              setChannelsOpen((open) => !open);
            }}
          >
            <Icon {...iconProps} />
            {linkPending === kind ? pendingLabel(label, channel) : label}
          </button>
          {channels && channelsOpen && LINK_CHANNELS.map(([value, name, hint]) => (
            <button
              key={value}
              type="button"
              className={`${rowClass} pl-12`}
              disabled={Boolean(linkPending)}
              onClick={(event) => { if (settledSince(event, channelsOpenedAt.current)) pick(kind, value); }}
            >
              <span className="flex flex-col">
                <span>{name}</span>{' '}
                <span className="text-14 text-zinc-500">{hint}</span>
              </span>
            </button>
          ))}
        </Fragment>
      ))}
      <Link to={href} className={rowClass} onClick={onAllLinks}>
        <Link2 {...iconProps} />
        All quick links{' '}
        <span className="ml-auto text-14 text-zinc-500">in Communications</span>
      </Link>
      {linkNotice && <div role="status" className="px-4 pb-3 text-14 text-zinc-700">{linkNotice}</div>}
      {linkError && <div role="alert" className="px-4 pb-3 text-14 text-alert-fg">{linkError}</div>}
    </div>
  );
}

// The two choices that can change a stop require a separate, deliberate press.
function DayStopActions({ office, actions, rowAction, settled, settledSince, onClose }) {
  const [panel, setPanel] = useState(null);
  const revealedAt = useRef(0);
  if (!office || !actions) return null;
  const { visit, technicians, onEnRoute, onProtocol, onRefresh } = actions;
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
    <div role="group" aria-label="Visit tools" onClickCapture={panel ? guardChoice : undefined}>
      <button type="button" className={rowClass} onClick={rowAction(() => onProtocol(visit))}>
        <ClipboardList {...iconProps} /> Protocol
      </button>
      {technicians.length > 0 && (
        <button type="button" className={rowClass} aria-expanded={panel === 'tech'} onClick={toggle('tech')}>
          <UserRound {...iconProps} /> Technician
          <span className="ml-auto text-ink-secondary">{visit.technicianName}</span>
        </button>
      )}
      {panel === 'tech' && technicians.length > 0 && (
        <div className="mx-4 [&_button]:min-h-11 [&_button]:text-14 [&_span]:text-14">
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
        <button type="button" className={`${rowClass} pl-12 font-bold`} onClick={rowAction(() => onEnRoute(visit))}>
          Mark en route
        </button>
      )}
    </div>
  );
}

// The phone stop menu is open while service is set. Only verified office staff see day actions and quick links.
// Review email, reassignment and en route each require a separate choice. The page closes the menu after a link is made.
export default function QuickActionMenu({ service, office, dayActions, onMessage, onQuickLink, linkPending, linkError, linkNotice, onReschedule, onCancel, onClose }) {
  const openedAt = useRef(0);
  const pressStartedAt = useRef(0);
  const dialogRef = useModalFocus(Boolean(service), onClose);
  useLockBodyScroll(Boolean(service));
  useEffect(() => {
    openedAt.current = Date.now();
    pressStartedAt.current = 0;
  }, [service]);
  if (!service) return null;

  const name = String(service.customerName || '').trim();
  const phone = stopPhone(service);
  const subtitle = stopSubtitle(service);
  const showMessage = Boolean(customerMessageHref(service, { requireCustomerId: !office }));
  const allLinksHref = office ? customerMessageHref(service, { requireCustomerId: true }) : null;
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
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={name ? `Actions for ${name}` : 'Stop actions'}
        className="fixed bottom-0 left-0 right-0 max-h-[85dvh] overflow-y-auto bg-white rounded-t-xl z-[9999]"
        style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
      >
        <div className="flex justify-center pt-2 pb-1"><div className="w-10 h-1 rounded-full bg-zinc-300" /></div>
        <div className="px-4 pb-3 border-0 border-b-hairline border-solid border-zinc-200">
          <div className="text-16 font-bold text-zinc-900 truncate">{name || 'Appointment'}</div>
          {subtitle && <div className="text-14 text-zinc-500 truncate">{subtitle}</div>}
        </div>
        {showMessage && (
          <button type="button" className={rowClass} onClick={rowAction(() => onMessage(service))}>
            <MessageSquare {...iconProps} />
            Message
          </button>
        )}
        {phone && (office ? (
          // After the menu closes: the bridge's own confirm is the tap that places (and pays for) the call.
          <button type="button" className={rowClass} onClick={rowAction(() => setTimeout(() => callViaBridge(phone, name, undefined, service.customerId), 0))}>
            <Phone {...iconProps} />
            Call
          </button>
        ) : (
          <a href={`tel:${phone}`} className={rowClass} onClick={rowAction()}>
            <Phone {...iconProps} />
            Call
          </a>
        ))}
        <DayStopActions key={dayActions?.visit.id} office={office} actions={dayActions} onClose={onClose}
          rowAction={rowAction} settled={settled} settledSince={settledSince} />
        {allLinksHref && (
          <QuickLinksGroup
            service={service}
            href={allLinksHref}
            settled={settled}
            settledSince={settledSince}
            onQuickLink={onQuickLink}
            linkPending={linkPending}
            linkError={linkError}
            linkNotice={linkNotice}
            onAllLinks={rowAction()}
          />
        )}
        {showReschedule && (
          <button type="button" className={rowClass} onClick={rowAction(() => onReschedule(service))}>
            <CalendarDays {...iconProps} />
            Reschedule
          </button>
        )}
        {canCancelVisit && (
          <button type="button" className={rowClass} onClick={rowAction(() => onCancel(service))}>
            <XCircle {...iconProps} />
            Cancel appointment
          </button>
        )}
        <button
          type="button"
          className="w-full min-h-[48px] text-center py-3 text-14 text-zinc-700 font-medium bg-white border-0 border-t-hairline border-solid border-zinc-200 u-focus-ring"
          onClick={onClose}
        >
          Close
        </button>
      </div>
    </div>,
    document.body,
  );
}
