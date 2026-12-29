// admin-ui-standard: v1
import { Suspense, useEffect, useRef, useState } from 'react';
import { ChevronLeft, Settings, X } from 'lucide-react';
import { lazyPanel } from '../LazyPanel';
import AdminLink from './AdminLink';
import '../../styles/admin-bell.css';
import useBellInbox from '../../hooks/useBellInbox';
import { Tab, TabList, Tabs } from '../ui';
import { HoldUntilFresh } from '../../hooks/usePhoneListReturn';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { isBellTextOpen } from '../../lib/adminBellText';
import { bellTime, cornerDateFor, openLabelFor, titleWithoutArea } from '../../lib/adminAlertRow';
import AdminBellActions, { AdminVoicemailListen } from './AdminBellActions';

const PushSettingsV2 = lazyPanel(() => import('./PushSettingsV2'));

function AdminPushStrip({ enabling, error, onClick }) {
  return (
    <div className="admin-bell-push-strip">
      <div className="admin-bell-push-title">Get push notifications on this device</div>
      <div className="admin-bell-push-body">Banner alerts for customer texts, schedule changes, and visit updates.</div>
      <button type="button" className="admin-bell-btn admin-bell-btn--primary waves-focus-ring" onClick={onClick} disabled={enabling}>
        {enabling ? 'Enabling\u2026' : 'Enable push'}
      </button>
      {error && <div className="admin-bell-error">{error}</div>}
    </div>
  );
}

function AdminBellCustomer({ n, customerName }) {
  if (!customerName) return null;
  const stop = (e) => e.stopPropagation();
  const customer = n.customer?.id ? (
    <AdminLink href={`/admin/customers?customerId=${encodeURIComponent(n.customer.id)}`} onClick={stop} onKeyDown={stop}>
      {customerName}
    </AdminLink>
  ) : customerName;
  return <div className="admin-bell-meta-row"><span className="admin-bell-customer">{customer}</span></div>;
}

function AdminBellRowHeader({ unread, title, chip, corner }) {
  return (
    <div className="admin-bell-card-head">
      {unread && <span className="admin-bell-unread-dot" aria-hidden="true" />}
      <div title={title} className="admin-bell-card-title">{title}</div>
      {chip && (
        <span className={`admin-bell-chip ${chip.label === 'Broken' ? 'admin-bell-chip--broken' : 'admin-bell-chip--needs'}`}>
          {chip.label}
        </span>
      )}
      <span className="admin-bell-corner">{corner}</span>
    </div>
  );
}

function AdminBellRowContent({ n, isMobile, helpers, handlers }) {
  const voicemail = helpers.voicemailRecordingFor(n, 'admin');
  // A long body is stored cut short, with the whole of it in `detail`: the card shows the whole one, once.
  const detail = helpers.fullTextFor(n, 'admin');
  const cut = detail && n.body && detail.replace(/\s+/g, ' ').startsWith(n.body.replace(/(?:\u2026|\.\.\.)\s*$/, '').trim().replace(/\s+/g, ' '));
  const sourceText = typeof n?.source_text === 'string' && n.source_text.trim() ? n.source_text : null;

  return (
    <>
      {sourceText && <div title={sourceText} className="admin-bell-source"><span>&ldquo;{sourceText}&rdquo;</span></div>}
      {n.body && !cut && <div className="admin-bell-body">{n.body}</div>}
      {detail && <div className="admin-bell-full-detail">{detail}</div>}
      {(n.ownerSaid || []).map((line) => <div key={line} className="admin-bell-source"><span>{line}</span></div>)}
      {voicemail && (
        <AdminVoicemailListen
          recordingId={voicemail}
          isMobile={isMobile}
          onListen={() => handlers.logBellButtonTap(n.id, 'voicemail_listen')}
        />
      )}
    </>
  );
}

function AdminBellRow({ n, isMobile, helpers, handlers, onClose }) {
  const href = helpers.linkFor(n);
  const unread = !n.read_at;
  const title = titleWithoutArea(helpers.displayTitle(n), helpers.areaChipLabel(n));

  const activateRow = async () => {
    if (unread) await handlers.markRead(n.id);
    if (href) handlers.openLink(href);
  };

  const onRowKeyDown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    void activateRow();
  };

  const openLabel = openLabelFor(n);
  const cardClass = `admin-bell-card${unread ? ' admin-bell-card--unread' : ''}${href ? ' admin-bell-card--clickable waves-focus-ring' : ''}`;

  return (
    <div
      role={href ? 'link' : undefined}
      tabIndex={href ? 0 : undefined}
      className={cardClass}
      onClick={activateRow}
      onKeyDown={href ? onRowKeyDown : undefined}
    >
      <AdminBellRowHeader
        unread={unread}
        title={title}
        chip={helpers.digestKindChip(n)}
        corner={cornerDateFor(n)}
      />
      <AdminBellCustomer n={n} customerName={helpers.customerNameFor(n, 'admin')} />
      <AdminBellRowContent n={n} isMobile={isMobile} helpers={helpers} handlers={handlers} />
      <AdminBellActions
        n={n}
        actions={helpers.actionsFor(n, 'admin')}
        replyHref={helpers.replyLinkFor(n, 'admin')}
        draftQuoteUrl={helpers.draftQuoteLinkFor(n, 'admin')}
        openHref={href}
        openLabel={openLabel || (/^review\b/i.test(title) ? 'Review' : 'Open')}
        keepOpen={Boolean(openLabel)}
        reportLink={helpers.reportLinkFor(n)}
        allowDone={helpers.canMarkDone(n, 'admin')}
        onOpen={activateRow}
        onReply={(e, target) => handlers.openReply(e, n, target)}
        onRunAction={(e, a) => handlers.runAction(e, n, a)}
        onDone={handlers.markDone}
        onLater={handlers.putLater}
        onOpenReport={handlers.openReport}
        onAsked={onClose}
      />
    </div>
  );
}

export function RecentlyDoneSection({
  isAdminRole, doneOpen, toggleDone, doneLoading, doneError, doneNote, doneRows, doneNext,
  loadDone, reopenDone, displayTitle,
}) {
  if (!isAdminRole) return null;
  const retry = doneError === 'load';
  return (
    <div className="admin-bell-footer-block">
      <button type="button" className="admin-bell-btn admin-bell-btn--link waves-focus-ring" onClick={toggleDone} aria-expanded={doneOpen}>
        {doneOpen ? 'Hide recently done' : 'Recently done'}
      </button>
      {doneOpen && (
        <div className="admin-bell-done-list">
          {doneLoading && <div className="admin-bell-done-sub">Loading{'\u2026'}</div>}
          {doneError && (
            <div role="alert" className="admin-bell-error">
              {doneError === 'reopen' ? 'Couldn\u2019t reopen that alert. Try again.' : 'Couldn\u2019t load recently done alerts.'}
            </div>
          )}
          {doneNote && <div role="status" className="admin-bell-done-sub">{doneNote}</div>}
          {!doneLoading && !doneError && doneRows.length === 0 && (
            <div className="admin-bell-done-sub">Nothing marked done in the last 7 days.</div>
          )}
          {doneRows.map((n) => (
            <div key={n.id} className="admin-bell-done-row">
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="admin-bell-done-title">{displayTitle(n)}</div>
                <div className="admin-bell-done-sub">{n.resolution || 'Marked done'} {'\u00b7'} {bellTime(n.done_at)}</div>
              </div>
              {n.reopenable && (
                <button type="button" className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring" onClick={() => reopenDone(n)}>
                  Reopen
                </button>
              )}
            </div>
          ))}
          {!doneLoading && (doneNext || retry) && (
            <button type="button" className="admin-bell-btn admin-bell-btn--primary waves-focus-ring" onClick={() => loadDone({ more: Boolean(doneNext) })}>
              {retry ? 'Retry' : 'Load more done'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AdminBellBody({
  isMobile, loading, loadFailed, notifications, groups, hasMore, loadingMore, moreFailed,
  loadNotifications, loadMore, helpers, handlers, doneProps, onClose,
}) {
  if (loadFailed) {
    return (
      <div className="admin-bell-empty">
        <div style={{ marginBottom: 12 }}>Notifications couldn&apos;t be loaded.</div>
        <button type="button" className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring" onClick={loadNotifications}>
          Retry
        </button>
      </div>
    );
  }
  // Rows from the last time stay in place, locked, until the bell has read them again.
  return loading && notifications.length === 0 ? <div className="admin-bell-empty">Loading{'\u2026'}</div> : (
    <>
      <HoldUntilFresh held={loading} noted>
      {notifications.length === 0 ? (
        <div className="admin-bell-empty">No notifications yet</div>
      ) : groups.map(([group, items]) => (
        <div key={group || 'ranked'}>
          {group && <div className="admin-bell-group-band">{group}</div>}
          <div className="admin-bell-list">
            {items.map((n) => (
              <AdminBellRow key={n.id} n={n} isMobile={isMobile} helpers={helpers} handlers={handlers} onClose={onClose} />
            ))}
          </div>
        </div>
      ))}
      {hasMore && (
        <div className="admin-bell-footer-block">
          {moreFailed && <div role="alert" className="admin-bell-error" style={{ marginBottom: 8 }}>Older notifications couldn&apos;t be loaded.</div>}
          <button type="button" className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring" onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? 'Loading\u2026' : moreFailed ? 'Retry' : 'Load'}
          </button>
        </div>
      )}
      </HoldUntilFresh>
      <RecentlyDoneSection {...doneProps} />
      {doneProps?.isAdminRole && (
        <div className="admin-bell-footer-block admin-bell-footer-links">
          <button type="button" className="admin-bell-btn admin-bell-btn--link waves-focus-ring"
            onClick={() => handlers.openLink('/admin/dispatch?tab=schedule&view=follow-ups')}>
            Schedule follow-ups
          </button>
        </div>
      )}
    </>
  );
}

// The title row. The gear opens the alert settings in this same panel; Back returns to the list (owner 2026-12-24).
function AdminBellHeader({ isMobile, unreadCount, reading, onMarkAllRead, alertSettings, onClose }) {
  const inSettings = alertSettings?.open === true;
  // The button just pressed is gone: focus moves to the one that undoes it, never out of the dialog.
  const swapRef = useRef(null);
  const wasInSettings = useRef(inSettings);
  useEffect(() => {
    if (wasInSettings.current !== inSettings) swapRef.current?.focus();
    wasInSettings.current = inSettings;
  }, [inSettings]);
  return (
    <div className="admin-bell-header">
      <div className="admin-bell-header-actions">
        {inSettings && (
          <button ref={swapRef} type="button" className="admin-bell-close waves-focus-ring" onClick={alertSettings.back} aria-label="Back">
            <ChevronLeft size={22} aria-hidden="true" />
          </button>
        )}
        <h2 className="admin-bell-title">{inSettings ? 'Settings' : 'Notifications'}</h2>
      </div>
      <div className="admin-bell-header-actions">
        {!inSettings && unreadCount > 0 && (
          <button type="button" className="admin-bell-btn admin-bell-btn--link waves-focus-ring" onClick={onMarkAllRead} disabled={reading}>
            Mark all read
          </button>
        )}
        {alertSettings && !inSettings && (
          <button ref={swapRef} type="button" className="admin-bell-close waves-focus-ring" onClick={alertSettings.show} aria-label="Settings">
            <Settings size={20} aria-hidden="true" />
          </button>
        )}
        <button type="button" className="admin-bell-close waves-focus-ring" onClick={onClose} aria-label={isMobile ? 'Close' : 'Close notifications'}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

const FILTERS = [['all', 'All'], ['people', 'People'], ['money', 'Money'], ['visits', 'Visits']];

function BellFilters({ inbox }) {
  if (!inbox.counts?.all) return null;
  return (
    <Tabs value={inbox.group} onValueChange={inbox.pick}>
      <TabList className="admin-bell-filters" aria-label="Notifications">
        {FILTERS.map(([key, label]) => (
          <Tab key={key} value={key} className="admin-bell-filter">{label}{inbox.counts[key] > 0 && <span className="u-nums">{inbox.counts[key]}</span>}</Tab>
        ))}
      </TabList>
    </Tabs>
  );
}

// What the last tap did, and the alert that cleared last, with its Undo.
function BellNotes({ actionNote, inbox }) {
  // A text sent from a row says so in the Cleared line.
  const note = inbox.note || (inbox.bar && actionNote === inbox.clearedBy ? null : actionNote);
  return (
    <>
      {note && <div role="status" className="admin-bell-status"><span>{note}</span></div>}
      {inbox.bar && (
        <div role="status" className="admin-bell-status admin-bell-cleared">
          <span>{inbox.bar}</span>
          <button type="button" className="admin-bell-btn admin-bell-btn--link waves-focus-ring" onClick={inbox.undo}>Undo</button>
        </div>
      )}
    </>
  );
}

// admin-shell-v2: the panel sits outside the admin frame, and the settings use the frame's colors.
function AdminBellSettings() {
  return (
    <div className="admin-shell-v2 admin-bell-scroll admin-bell-settings">
      <Suspense fallback={<div role="status" className="admin-bell-empty">Loading{'\u2026'}</div>}><PushSettingsV2 /></Suspense>
    </div>
  );
}

export default function AdminBellPanel({
  panelRef, isMobile, unreadCount, onClose, markAllRead,
  showPushStrip, pushEnabling, pushError, handleEnablePush,
  actionNote,
  loading, loadFailed, notifications, groups, hasMore, loadingMore, moreFailed,
  loadNotifications, loadMore, helpers, handlers, doneProps, alertSettings,
}) {
  const [readState, setReadState] = useState('idle');
  // The open list keeps itself current. Not over a read already running, a text being written, or more rows than one read holds.
  useVisiblePageRefresh(() => {
    if (loading || loadingMore || loadFailed || isBellTextOpen() || notifications.length > 100) return undefined;
    return loadNotifications({ silent: true });
  });
  const inbox = useBellInbox({
    enabled: doneProps?.isAdminRole === true,
    list: { notifications, loading, loadFailed, hasMore, loadingMore, moreFailed, loadNotifications, loadMore },
  });
  const rowHandlers = {
    ...handlers,
    ...(doneProps?.isAdminRole && { putLater: inbox.putLater }),
    markDone: (...args) => { inbox.forgetLater(); return handlers.markDone(...args); },
  };
  const handleMarkAllRead = async () => {
    setReadState('saving');
    setReadState(await markAllRead() ? 'idle' : 'failed');
  };
  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label="Notifications"
      className={`admin-bell-panel ${isMobile ? 'admin-bell-panel--mobile' : 'admin-bell-panel--desktop'}`}
    >
      <AdminBellHeader isMobile={isMobile} unreadCount={unreadCount} reading={readState === 'saving'} onMarkAllRead={handleMarkAllRead}
        alertSettings={alertSettings} onClose={onClose} />
      {alertSettings?.open ? <AdminBellSettings /> : (<>
      {readState === 'failed' && (
        <div role="alert" className="admin-bell-error" style={{ marginTop: 0, padding: '8px 16px', borderBottom: '1px solid var(--bell-border)', background: 'var(--bell-bg)' }}>
          Couldn’t mark all read. Try again.
        </div>
      )}

      <BellFilters inbox={inbox} />
      <BellNotes actionNote={actionNote} inbox={inbox} />
      <div className="admin-bell-scroll">
        {showPushStrip && <AdminPushStrip enabling={pushEnabling} error={pushError} onClick={handleEnablePush} />}
        <AdminBellBody
          isMobile={isMobile}
          {...inbox.view}
          groups={inbox.group === 'all' ? groups : [[null, inbox.view.notifications]]}
          helpers={helpers}
          handlers={rowHandlers}
          doneProps={doneProps}
          onClose={onClose}
        />
      </div>
      </>)}
    </div>
  );
}
