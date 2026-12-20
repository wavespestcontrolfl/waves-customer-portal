// admin-ui-standard: v1
import { useState } from 'react';
import {
  Bell, Calendar, CreditCard, FileText, Mail, MessageSquare, Package,
  PhoneMissed, UserPlus, Voicemail, X,
} from 'lucide-react';
import '../../styles/admin-bell.css';
import AdminBellActions, { AdminVoicemailListen } from './AdminBellActions';

const CATEGORY_ICON_MAP = {
  inbound_sms: MessageSquare,
  inbound_email: Mail,
  email_alert: Mail,
  missed_call: PhoneMissed,
  voicemail_callback: Voicemail,
  billing: CreditCard,
  payment: CreditCard,
  tax: CreditCard,
  schedule: Calendar,
  schedule_conflict: Calendar,
  appointment: Calendar,
  estimate: FileText,
  estimate_hot_view: FileText,
  estimate_stuck: FileText,
  new_lead: UserPlus,
  lead: UserPlus,
  inventory: Package,
};

function CategoryIcon({ category }) {
  const Icon = CATEGORY_ICON_MAP[category] || Bell;
  return (
    <span className="admin-bell-icon-box" aria-hidden="true">
      <Icon size={16} strokeWidth={2} />
    </span>
  );
}

function AdminPushStrip({ enabling, error, onClick }) {
  return (
    <div className="admin-bell-push-strip">
      <div className="admin-bell-push-title">Get push notifications on this device</div>
      <div className="admin-bell-push-body">Banner alerts for customer texts, schedule changes, and visit updates.</div>
      <button type="button" className="admin-bell-btn admin-bell-btn--primary waves-focus-ring" style={{ justifySelf: 'start' }} onClick={onClick} disabled={enabling}>
        {enabling ? 'Enabling\u2026' : 'Enable push'}
      </button>
      {error && <div className="admin-bell-error">{error}</div>}
    </div>
  );
}

function AdminCustomerLine({ n, customerName }) {
  if (!customerName) return null;
  const stop = (e) => e.stopPropagation();
  return (
    <div className="admin-bell-customer">
      Customer:{' '}
      {n.customer?.id ? (
        <a href={`/admin/customers?customerId=${encodeURIComponent(n.customer.id)}`} onClick={stop} onKeyDown={stop}>
          {customerName}
        </a>
      ) : customerName}
    </div>
  );
}

function AdminBellRowHeader({ unread, title, chip, area }) {
  return (
    <div className="admin-bell-card-head">
      {unread && <span className="admin-bell-unread-dot" aria-hidden="true" />}
      <div title={title} className="admin-bell-card-title">{title}</div>
      {chip && (
        <span className={`admin-bell-chip ${chip.label === 'Broken' ? 'admin-bell-chip--broken' : 'admin-bell-chip--needs'}`}>
          {chip.label}
        </span>
      )}
      {area && <span data-testid="area-chip" className="admin-bell-chip">{area}</span>}
    </div>
  );
}

function AdminBellRowContent({ n, isMobile, helpers, handlers }) {
  const customerName = helpers.customerNameFor(n, 'admin');
  const voicemail = helpers.voicemailRecordingFor(n, 'admin');
  const sourceText = typeof n?.source_text === 'string' && n.source_text.trim() ? n.source_text : null;

  return (
    <>
      <div className="admin-bell-meta-row">
        <span>{helpers.timeAgo(n.created_at)}</span>
      </div>
      {sourceText && <div title={sourceText} className="admin-bell-source">&ldquo;{sourceText}&rdquo;</div>}
      {n.body && <div title={n.body} className="admin-bell-body">{n.body}</div>}
      <AdminCustomerLine n={n} customerName={customerName} />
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

function AdminBellRow({ n, isMobile, helpers, handlers }) {
  const href = helpers.linkFor(n);
  const unread = !n.read_at;
  const canSendToClaude = Boolean(n.sendToClaude && handlers.sendRowToClaude);
  const canCopyToClaude = Boolean(!n.sendToClaude && n.sendCopyToClaude && handlers.sendRowCopyToClaude);

  const activateRow = async () => {
    if (unread) await handlers.markRead(n.id);
    if (href) handlers.openLink(href);
  };

  const onRowKeyDown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    void activateRow();
  };

  const cardClass = `admin-bell-card${unread ? ' admin-bell-card--unread' : ''}${href ? ' admin-bell-card--clickable waves-focus-ring' : ''}`;

  return (
    <div
      role={href ? 'link' : undefined}
      tabIndex={href ? 0 : undefined}
      className={cardClass}
      onClick={activateRow}
      onKeyDown={href ? onRowKeyDown : undefined}
    >
      <CategoryIcon category={n.category} />
      <div className="admin-bell-card-main">
        <AdminBellRowHeader
          unread={unread}
          title={helpers.displayTitle(n)}
          chip={helpers.digestKindChip(n)}
          area={helpers.areaChipLabel(n)}
        />
        <AdminBellRowContent n={n} isMobile={isMobile} helpers={helpers} handlers={handlers} />
        <AdminBellActions
          n={n}
          actions={helpers.actionsFor(n, 'admin')}
          replyHref={helpers.replyLinkFor(n, 'admin')}
          draftQuoteUrl={helpers.draftQuoteLinkFor(n, 'admin')}
          fullText={helpers.fullTextFor(n, 'admin')}
          reportLink={helpers.reportLinkFor(n)}
          allowDone={helpers.canMarkDone(n, 'admin')}
          canSendToClaude={canSendToClaude}
          canCopyToClaude={canCopyToClaude}
          onReply={(e, target) => handlers.openReply(e, n, target)}
          onRunAction={(e, a) => handlers.runAction(e, n, a)}
          onDone={handlers.markDone}
          onOpenReport={handlers.openReport}
          onSendToClaude={handlers.sendRowToClaude}
          onSendCopyToClaude={handlers.sendRowCopyToClaude}
        />
      </div>
    </div>
  );
}

function RecentlyDoneSection({
  isAdminRole, doneOpen, toggleDone, doneLoading, doneError, doneNote, doneRows, doneNext,
  loadDone, reopenDone, displayTitle, timeAgo,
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
                <div className="admin-bell-done-sub">{n.resolution || 'Marked done'} {'\u00b7'} {timeAgo(n.done_at)}</div>
              </div>
              {n.reopenable && (
                <button type="button" className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring" onClick={() => reopenDone(n)}>
                  Reopen
                </button>
              )}
            </div>
          ))}
          {!doneLoading && (doneNext || retry) && (
            <button type="button" className="admin-bell-btn admin-bell-btn--link waves-focus-ring" onClick={() => loadDone({ more: Boolean(doneNext) })}>
              {retry ? 'Try again' : 'Load more done'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AdminBellBody({
  isMobile, loading, loadFailed, notifications, groups, hasMore, loadingMore, moreFailed,
  loadNotifications, loadMore, helpers, handlers, doneProps, settingsHref, onClose,
}) {
  if (loading) return <div className="admin-bell-empty">Loading{'\u2026'}</div>;
  if (loadFailed) {
    return (
      <div className="admin-bell-empty">
        <div style={{ marginBottom: 12 }}>Notifications couldn&apos;t be loaded.</div>
        <button type="button" className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring" onClick={loadNotifications}>
          Try again
        </button>
      </div>
    );
  }
  return (
    <>
      {notifications.length === 0 ? (
        <div className="admin-bell-empty">No notifications yet</div>
      ) : groups.map(([group, items]) => (
        <div key={group || 'ranked'}>
          {group && <div className="admin-bell-group-band">{group}</div>}
          <div className="admin-bell-list">
            {items.map((n) => (
              <AdminBellRow key={n.id} n={n} isMobile={isMobile} helpers={helpers} handlers={handlers} />
            ))}
          </div>
        </div>
      ))}
      {hasMore && (
        <div className="admin-bell-footer-block">
          {moreFailed && <div role="alert" className="admin-bell-error" style={{ marginBottom: 8 }}>Older notifications couldn&apos;t be loaded.</div>}
          <button type="button" className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring" onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? 'Loading\u2026' : moreFailed ? 'Try again' : 'Load more'}
          </button>
        </div>
      )}
      <RecentlyDoneSection {...doneProps} />
      {doneProps?.isAdminRole && (
        <div className="admin-bell-footer-block">
          <a href="/admin/alerts" className="admin-bell-settings-link waves-focus-ring" onClick={onClose}>
            See all alerts {'\u2192'}
          </a>
        </div>
      )}
      {settingsHref && (
        <div className="admin-bell-footer-block">
          <a href={settingsHref} className="admin-bell-settings-link waves-focus-ring">Notification settings {'\u2192'}</a>
        </div>
      )}
    </>
  );
}

export default function AdminBellPanel({
  panelRef, isMobile, unreadCount, onClose, markAllRead,
  showPushStrip, pushEnabling, pushError, handleEnablePush,
  actionNote, undoOffer, canUndo, undoSend,
  loading, loadFailed, notifications, groups, hasMore, loadingMore, moreFailed,
  loadNotifications, loadMore, helpers, handlers, doneProps, settingsHref,
}) {
  const [readState, setReadState] = useState('idle');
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
      <div className="admin-bell-header">
        <h2 className="admin-bell-title">Notifications</h2>
        <div className="admin-bell-header-actions">
          {unreadCount > 0 && (
            <button type="button" className="admin-bell-btn admin-bell-btn--link waves-focus-ring" onClick={handleMarkAllRead} disabled={readState === 'saving'}>
              Mark all read
            </button>
          )}
          <button type="button" className="admin-bell-close waves-focus-ring" onClick={onClose} aria-label={isMobile ? 'Close' : 'Close notifications'}>
            <X size={20} aria-hidden="true" />
          </button>
        </div>
      </div>
      {readState === 'failed' && (
        <div role="alert" className="admin-bell-error" style={{ marginTop: 0, padding: '8px 16px', borderBottom: '1px solid var(--bell-border)', background: 'var(--bell-bg)' }}>
          Couldn’t mark all read. Try again.
        </div>
      )}

      {actionNote && (
        <div role="status" className="admin-bell-status">
          <span>{actionNote}</span>
          {undoOffer && canUndo && (
            <button type="button" className="admin-bell-btn admin-bell-btn--secondary waves-focus-ring" onClick={undoSend}>
              Undo
            </button>
          )}
        </div>
      )}
      <div className="admin-bell-scroll">
        {showPushStrip && <AdminPushStrip enabling={pushEnabling} error={pushError} onClick={handleEnablePush} />}
        {doneProps.isAdminRole && (
          <button type="button" className="admin-bell-btn admin-bell-btn--link waves-focus-ring"
            onClick={() => handlers.openLink('/admin/dispatch?tab=schedule&view=follow-ups')}>
            Schedule follow-ups
          </button>
        )}
        <AdminBellBody
          isMobile={isMobile}
          loading={loading}
          loadFailed={loadFailed}
          notifications={notifications}
          groups={groups}
          hasMore={hasMore}
          loadingMore={loadingMore}
          moreFailed={moreFailed}
          loadNotifications={loadNotifications}
          loadMore={loadMore}
          helpers={helpers}
          handlers={handlers}
          doneProps={doneProps}
          settingsHref={settingsHref}
          onClose={onClose}
        />
      </div>
    </div>
  );
}
