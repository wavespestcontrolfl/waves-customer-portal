// admin-ui-standard: v1
import { useState } from 'react';
import { X } from 'lucide-react';
import '../../styles/admin-bell.css';
import AdminBellActions, { AdminVoicemailListen, MoreToggleButton, rowHasMoreItems } from './AdminBellActions';

// The area shows once, on the meta line: a title written as "<Area> — <rest>" drops that prefix.
function titleWithoutArea(title, area) {
  const prefix = area ? `${area} \u2014 ` : '';
  if (!prefix || !title.startsWith(prefix)) return title;
  const rest = title.slice(prefix.length);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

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

function AdminBellMetaRow({ n, area, customerName, timeAgo }) {
  const stop = (e) => e.stopPropagation();
  const customer = n.customer?.id ? (
    <a href={`/admin/customers?customerId=${encodeURIComponent(n.customer.id)}`} onClick={stop} onKeyDown={stop}>
      {customerName}
    </a>
  ) : customerName;
  const parts = [
    area && <span key="area" data-testid="area-chip" className="admin-bell-area">{area}</span>,
    customerName && <span key="customer" className="admin-bell-customer">{customer}</span>,
    <span key="time">{timeAgo(n.created_at)}</span>,
  ].filter(Boolean);
  return (
    <div className="admin-bell-meta-row">
      {parts.flatMap((part, i) => (i ? [<span key={`sep-${i}`} className="admin-bell-sep" aria-hidden="true">{'\u00b7'}</span>, part] : [part]))}
    </div>
  );
}

function AdminBellRowHeader({ unread, title, chip, more }) {
  return (
    <div className="admin-bell-card-head">
      {unread && <span className="admin-bell-unread-dot" aria-hidden="true" />}
      <div title={title} className="admin-bell-card-title">{title}</div>
      {chip && (
        <span className={`admin-bell-chip ${chip.label === 'Broken' ? 'admin-bell-chip--broken' : 'admin-bell-chip--needs'}`}>
          {chip.label}
        </span>
      )}
      {more}
    </div>
  );
}

function AdminBellRowContent({ n, isMobile, helpers, handlers }) {
  const voicemail = helpers.voicemailRecordingFor(n, 'admin');
  const sourceText = typeof n?.source_text === 'string' && n.source_text.trim() ? n.source_text : null;

  return (
    <>
      {sourceText && <div title={sourceText} className="admin-bell-source"><span>&ldquo;{sourceText}&rdquo;</span></div>}
      {n.body && <div title={n.body} className="admin-bell-body">{n.body}</div>}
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
  const [moreOpen, setMoreOpen] = useState(false);
  // Show full text unclamps the whole card (title, quote, body) and shows the stored detail.
  const [expanded, setExpanded] = useState(false);
  const href = helpers.linkFor(n);
  const unread = !n.read_at;
  const canSendToClaude = Boolean(n.sendToClaude && handlers.sendRowToClaude);
  const canCopyToClaude = Boolean(!n.sendToClaude && n.sendCopyToClaude && handlers.sendRowCopyToClaude);
  const area = helpers.areaChipLabel(n);
  const title = titleWithoutArea(helpers.displayTitle(n), area);
  const fullText = helpers.fullTextFor(n, 'admin');
  const reportLink = helpers.reportLinkFor(n);
  const canExpand = Boolean(fullText || n.body || n.source_text || title);
  const hasMore = rowHasMoreItems({ canExpand, reportLink, canSendToClaude, canCopyToClaude });

  const activateRow = async () => {
    if (unread) await handlers.markRead(n.id);
    if (href) handlers.openLink(href);
  };

  const onRowKeyDown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    void activateRow();
  };

  const cardClass = `admin-bell-card${unread ? ' admin-bell-card--unread' : ''}${expanded ? ' admin-bell-card--expanded' : ''}${href ? ' admin-bell-card--clickable waves-focus-ring' : ''}`;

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
        more={hasMore && <MoreToggleButton moreOpen={moreOpen} setMoreOpen={setMoreOpen} />}
      />
      <AdminBellMetaRow n={n} area={area} customerName={helpers.customerNameFor(n, 'admin')} timeAgo={helpers.timeAgo} />
      <AdminBellRowContent n={n} isMobile={isMobile} helpers={helpers} handlers={handlers} />
      <AdminBellActions
        n={n}
        actions={helpers.actionsFor(n, 'admin')}
        replyHref={helpers.replyLinkFor(n, 'admin')}
        draftQuoteUrl={helpers.draftQuoteLinkFor(n, 'admin')}
        openHref={href}
        openLabel={/^review\b/i.test(title) ? 'Review' : 'Open'}
        fullText={fullText}
        canExpand={canExpand}
        detailOpen={expanded}
        setDetailOpen={setExpanded}
        reportLink={reportLink}
        allowDone={helpers.canMarkDone(n, 'admin')}
        canSendToClaude={canSendToClaude}
        canCopyToClaude={canCopyToClaude}
        moreOpen={moreOpen && hasMore}
        setMoreOpen={setMoreOpen}
        onOpen={activateRow}
        onReply={(e, target) => handlers.openReply(e, n, target)}
        onRunAction={(e, a) => handlers.runAction(e, n, a)}
        onDone={handlers.markDone}
        onOpenReport={handlers.openReport}
        onSendToClaude={handlers.sendRowToClaude}
        onSendCopyToClaude={handlers.sendRowCopyToClaude}
      />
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
            <button type="button" className="admin-bell-btn admin-bell-btn--primary waves-focus-ring" onClick={() => loadDone({ more: Boolean(doneNext) })}>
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
        <div className="admin-bell-footer-block admin-bell-footer-links">
          <button type="button" className="admin-bell-btn admin-bell-btn--link waves-focus-ring"
            onClick={() => handlers.openLink('/admin/dispatch?tab=schedule&view=follow-ups')}>
            Schedule follow-ups
          </button>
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
