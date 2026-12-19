// client/src/pages/admin/ForgottenMoneyStrip.jsx
//
// Daily forgotten-money list for admin Schedule follow-ups (owner 2026-12-18).
// Surfaces three truth-backed leaks where office staff actually look:
//   1. Unclosed on-site past visits (started by a tech, never closed/billed).
//   2. Dropped confirmed phone bookings (confirmed call with no visit created).
//   3. Forgotten promised phone quotes (>24h old with no delivered quote/visit).
// Read-only: texts nobody, bills nobody. Renders nothing for techs.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { adminFetch } from '../../utils/admin-fetch';
import { formatETDate, formatETDateOnly } from '../../lib/timezone';

const INITIAL_LIMIT = 25;
const PAGE_LIMIT = 200;

function mergeUniqueRows(existing, incoming, keyField) {
  const out = [...existing];
  const seen = new Set(existing.map((r) => String(r[keyField])));
  for (const row of incoming) {
    const key = String(row[keyField]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function mergeSnapshotPage(prev, next, append) {
  if (!append || !prev) return next;
  return {
    ...next,
    stuckOnSite: mergeUniqueRows(prev.stuckOnSite || [], next.stuckOnSite || [], 'id'),
    droppedBookings: mergeUniqueRows(prev.droppedBookings || [], next.droppedBookings || [], 'callLogId'),
    forgottenQuotes: mergeUniqueRows(prev.forgottenQuotes || [], next.forgottenQuotes || [], 'callLogId'),
  };
}

function formatUsd(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return null;
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function Section({ title, count, shownCount, onLoadMore, loadingMore, children }) {
  if (!count) return null;
  const remaining = Math.max(0, count - shownCount);
  return (
    <div className="border-0 border-t border-solid border-zinc-200 pt-3">
      <div className="mb-2 flex items-center justify-between gap-2 text-14 font-semibold text-zinc-900">
        <span>
          {title} <span className="u-nums text-ink-secondary font-normal">({count})</span>
        </span>
        {remaining > 0 && onLoadMore && (
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loadingMore}
            className="shrink-0 whitespace-nowrap rounded-full bg-white border border-hairline border-solid border-zinc-200 text-zinc-900 font-medium text-14 u-focus-ring cursor-pointer"
            style={{ padding: '4px 12px' }}
          >
            {loadingMore ? 'Loading…' : `Load more (${remaining} left)`}
          </button>
        )}
      </div>
      <ul className="m-0 flex flex-col gap-2 list-none p-0">{children}</ul>
    </div>
  );
}

function ItemRow({ title, subtitle, link, cta }) {
  const inRouter = useInRouterContext();
  const isSpaPath = inRouter && typeof link === 'string' && link.startsWith('/admin');
  const linkClass = 'shrink-0 self-start sm:self-center rounded-full bg-white border border-hairline border-solid border-zinc-200 text-zinc-900 font-medium u-focus-ring no-underline text-14';
  return (
    <li className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between rounded border border-hairline border-zinc-200 px-3 py-2">
      <div className="min-w-0">
        <div className="text-14 font-medium text-zinc-900 break-words">{title}</div>
        <div className="text-14 text-ink-secondary u-nums">{subtitle}</div>
      </div>
      {isSpaPath ? (
        <Link to={link} className={linkClass} style={{ padding: '6px 14px' }}>
          {cta}
        </Link>
      ) : (
        <a href={link} className={linkClass} style={{ padding: '6px 14px' }}>
          {cta}
        </a>
      )}
    </li>
  );
}

function SummaryBadges({ summary, stuckUsd }) {
  return (
    <span className="flex flex-wrap items-center gap-2 text-14 font-normal text-ink-secondary">
      {summary.stuckOnSiteCount > 0 && (
        <span className="u-nums">
          {summary.stuckOnSiteCount} unclosed on-site{stuckUsd ? ` (${stuckUsd})` : ''}
        </span>
      )}
      {summary.droppedBookingsCount > 0 && (
        <span className="u-nums text-alert-fg font-medium">
          {summary.droppedBookingsCount} dropped {summary.droppedBookingsCount === 1 ? 'booking' : 'bookings'}
        </span>
      )}
      {summary.forgottenQuotesCount > 0 && (
        <span className="u-nums">
          {summary.forgottenQuotesCount} unsent {summary.forgottenQuotesCount === 1 ? 'quote' : 'quotes'}
        </span>
      )}
    </span>
  );
}

function ForgottenMoneySections({ summary, dropped, stuck, quotes, onLoadMore, loadingMore }) {
  return (
    <div className="mt-3 flex flex-col gap-3">
      <Section title="Dropped confirmed phone bookings" count={summary.droppedBookingsCount} shownCount={dropped.length} onLoadMore={onLoadMore} loadingMore={loadingMore}>
        {dropped.map((row) => (
          <ItemRow
            key={row.callLogId}
            title={`${row.callerName} · ${row.serviceName}`}
            subtitle={[
              `Call ${row.callAt ? formatETDate(row.callAt, { month: 'short', day: 'numeric' }) : 'recent'}`,
              row.confirmedStartAt ? `agreed ${formatETDate(row.confirmedStartAt, { month: 'short', day: 'numeric' })}` : null,
            ].filter(Boolean).join(' · ')}
            link={row.link}
            cta="Open call"
          />
        ))}
      </Section>

      <Section title="Unclosed on-site past visits" count={summary.stuckOnSiteCount} shownCount={stuck.length} onLoadMore={onLoadMore} loadingMore={loadingMore}>
        {stuck.map((row) => (
          <ItemRow
            key={row.id}
            title={`${row.customerName} · ${row.serviceType}`}
            subtitle={[
              row.scheduledDate ? formatETDateOnly(row.scheduledDate) : 'Past visit',
              formatUsd(row.estimatedPrice),
              row.invoiceStatus === 'draft' ? 'draft invoice unsent' : null,
            ].filter(Boolean).join(' · ')}
            link={row.link}
            cta="Open visit"
          />
        ))}
      </Section>

      <Section title="Promised phone quotes still unsent (>24h)" count={summary.forgottenQuotesCount} shownCount={quotes.length} onLoadMore={onLoadMore} loadingMore={loadingMore}>
        {quotes.map((row) => (
          <ItemRow
            key={row.callLogId}
            title={`${row.callerName} · ${row.serviceName}`}
            subtitle={[
              `Call ${row.callAt ? formatETDate(row.callAt, { month: 'short', day: 'numeric' }) : 'recent'}`,
              row.hasDraftEstimate ? 'draft unsent' : 'no estimate sent',
            ].join(' · ')}
            link={row.link}
            cta="Open call"
          />
        ))}
      </Section>
    </div>
  );
}

export default function ForgottenMoneyStrip({ enabled = false, refreshKey = 0 }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [nextOffset, setNextOffset] = useState(INITIAL_LIMIT);
  const [loadingMore, setLoadingMore] = useState(false);
  const reqIdRef = useRef(0);

  const loadPage = useCallback(async (reqLimit, reqOffset, append) => {
    const seq = ++reqIdRef.current;
    try {
      const res = await adminFetch(`/admin/schedule/forgotten-money?limit=${reqLimit}&offset=${reqOffset}`);
      if (seq !== reqIdRef.current) return;
      setFailed(false);
      if (res && typeof res.totalCount === 'number') {
        setData((prev) => mergeSnapshotPage(prev, res, append));
        setNextOffset(reqOffset + reqLimit);
      } else throw new Error("Missing follow-up count");
    } catch {
      if (seq !== reqIdRef.current) return;
      setFailed(true);
      if (!append) setData(null);
    } finally {
      if (seq === reqIdRef.current) setLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      reqIdRef.current += 1;
      setData(null);
      return undefined;
    }
    setLoadingMore(false);
    setNextOffset(INITIAL_LIMIT);
    loadPage(INITIAL_LIMIT, 0, false);
    return undefined;
  }, [enabled, refreshKey, loadPage]);

  if (!enabled) return null;
  if (!data) return <p role="status">{failed ? 'Could not load money follow-ups.' : 'Loading money follow-ups…'}</p>;
  if (!data.totalCount) return <p>No missed bookings, unsent quotes or unclosed visits.</p>;

  const summary = data.summary || {};
  const stuck = Array.isArray(data.stuckOnSite) ? data.stuckOnSite : [];
  const dropped = Array.isArray(data.droppedBookings) ? data.droppedBookings : [];
  const quotes = Array.isArray(data.forgottenQuotes) ? data.forgottenQuotes : [];
  const stuckUsd = formatUsd(summary.stuckOnSiteUsd);
  const handleLoadMore = () => {
    setLoadingMore(true);
    loadPage(PAGE_LIMIT, nextOffset, true);
  };

  return (
    <details
      className="mb-3 rounded-md border border-solid border-zinc-200 bg-white px-4 py-3"
      data-testid="forgotten-money-strip"
    >
      <summary className="cursor-pointer text-zinc-900 font-medium flex flex-wrap items-center gap-x-3 gap-y-1" style={{ fontSize: 16 }}>
        <span>
          Forgotten money &amp; follow-ups <span className="u-nums text-alert-fg font-semibold">({data.totalCount})</span>
        </span>
        <SummaryBadges summary={summary} stuckUsd={stuckUsd} />
      </summary>
      {failed && <p role="alert">Could not load more items. Try again.</p>}
      <ForgottenMoneySections
        summary={summary}
        dropped={dropped}
        stuck={stuck}
        quotes={quotes}
        onLoadMore={handleLoadMore}
        loadingMore={loadingMore}
      />
    </details>
  );
}
