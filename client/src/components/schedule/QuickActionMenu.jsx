import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { CalendarDays, ClipboardList, Link2, MessageSquare, Navigation, Phone, UserRound, XCircle } from 'lucide-react';
import { Button, buttonStyles, UiSurface } from '../ui';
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

const rowClass = 'flex items-center gap-3 w-full min-h-12 text-left px-3 py-2 text-14 font-medium text-[color:var(--waves-ocean)] border-0 no-underline rounded-[10px] hover:bg-surface-hover aria-expanded:bg-[var(--waves-ice)] u-focus-ring';
const iconProps = { size: 18, strokeWidth: 1.8, className: 'shrink-0', 'aria-hidden': true };
// Office Quick links: each one mints a link for this visit's customer and opens the message sheet with it in the
// draft (useStopQuickLinks). The /customer-link route is office-only.
const REVIEW_REQUEST = 'review_request';
const QUICK_LINKS = [
  { kind: 'pay_balance', label: 'Pay balance link' },
  { kind: REVIEW_REQUEST, label: 'Review request', channels: true },
  { kind: 'service_report', label: 'Service report link' },
  { kind: 'prep_guide', label: 'Visit prep guide' },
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
    <div role="group" aria-labelledby="stop-menu-quick-links" className="rounded-[14px] bg-[var(--surface-primary)] p-3">
      <div id="stop-menu-quick-links" className="pb-1 pl-1 text-14 font-semibold">Quick links</div>
      <div className="u-mobile-slider flex md:flex-wrap gap-2 p-1">
        {QUICK_LINKS.map(({ kind, label, channels }) => (
          <Button
            key={kind}
            className="shrink-0 whitespace-nowrap !min-h-12"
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
            {linkPending === kind ? pendingLabel(label, channel) : label}
          </Button>
        ))}
      </div>
      {channelsOpen && (
        <div role="group" aria-label="Review request" className="mt-2 grid gap-2">
          {LINK_CHANNELS.map(([value, name, hint]) => (
            <button
              key={value}
              type="button"
              className={`${rowClass} bg-[var(--waves-ice)]`}
              disabled={Boolean(linkPending)}
              onClick={(event) => { if (settledSince(event, channelsOpenedAt.current)) pick(REVIEW_REQUEST, value); }}
            >
              <span className="flex flex-col">
                <span>{name}</span>{' '}
                <span className="text-14 text-ink-secondary font-normal">{hint}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      <Link to={href} className={rowClass} onClick={onAllLinks}>
        <Link2 {...iconProps} />
        All quick links{' '}
        <span className="ml-auto text-14 font-normal text-ink-secondary">in Communications</span>
      </Link>
      {linkNotice && <div role="status" className="px-3 py-2 text-14 text-ink-primary">{linkNotice}</div>}
      {linkError && <div role="alert" className="px-3 py-2 text-14 text-alert-fg">{linkError}</div>}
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
    <div role="group" aria-label="Visit tools" className="rounded-[14px] bg-[var(--surface-primary)] p-1" onClickCapture={panel ? guardChoice : undefined}>
      <button type="button" className={rowClass} onClick={rowAction(() => onProtocol(visit))}>
        <ClipboardList {...iconProps} /> Protocol
      </button>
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
      <UiSurface
        density="touch"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={name ? `Actions for ${name}` : 'Stop actions'}
        className="admin-shell-v2 fixed bottom-0 inset-x-0 mx-auto w-full max-w-xl max-h-[85dvh] overflow-y-auto overscroll-contain rounded-t-[14px] bg-[var(--surface-page)] text-[color:var(--text-primary)] px-4 pt-3 space-y-3 z-[9999] [overflow-wrap:anywhere]"
        style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
      >
        <header>
          <div aria-hidden="true" className="mx-auto mb-3 w-10 h-1 rounded-full bg-[var(--border-strong)]" />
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
            <a href={`tel:${phone}`} className={buttonStyles({ density: 'touch' })} onClick={rowAction()}>
              <Phone {...iconProps} /> Call
            </a>
          ))}
        </div>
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
          <Button className="w-full !min-h-12" onClick={rowAction(() => onReschedule(service))}>
            <CalendarDays {...iconProps} /> Reschedule
          </Button>
        )}
        <div className="flex gap-2">
          {canCancelVisit && (
            <Button variant="ghost" className="flex-auto" onClick={rowAction(() => onCancel(service))}>
              <XCircle {...iconProps} /> Cancel appointment
            </Button>
          )}
          <Button variant="ghost" className="flex-auto" onClick={onClose}>Close</Button>
        </div>
      </UiSurface>
    </div>,
    document.body,
  );
}
