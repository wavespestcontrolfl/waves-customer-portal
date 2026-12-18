// client/src/pages/admin/ForgottenMoneyStrip.jsx
//
// Daily forgotten-money list for the admin Schedule page (owner 2026-12-18).
// Surfaces three truth-backed leaks where office staff actually look:
//   1. Unclosed on-site past visits (started by a tech, never closed/billed).
//   2. Dropped confirmed phone bookings (confirmed call with no visit created).
//   3. Forgotten promised phone quotes (>24h old with no delivered quote/visit).
// Read-only: texts nobody, bills nobody. Renders nothing for techs or when clean.
import React, { useCallback, useEffect, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import { formatETDate, formatETDateOnly } from '../../lib/timezone';

function formatUsd(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return null;
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function Section({ title, count, children }) {
  if (!count) return null;
  return (
    <div className="border-0 border-t border-solid border-zinc-200 pt-3">
      <div className="mb-2 text-14 font-semibold text-zinc-900">
        {title} <span className="u-nums text-ink-secondary font-normal">({count})</span>
      </div>
      <ul className="m-0 flex flex-col gap-2 list-none p-0">{children}</ul>
    </div>
  );
}

function ItemRow({ title, subtitle, link, cta }) {
  return (
    <li className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between rounded border border-hairline border-zinc-200 px-3 py-2">
      <div className="min-w-0">
        <div className="text-14 font-medium text-zinc-900 break-words">{title}</div>
        <div className="text-14 text-ink-secondary u-nums">{subtitle}</div>
      </div>
      <a
        href={link}
        className="shrink-0 self-start sm:self-center rounded-full bg-white border border-hairline border-solid border-zinc-200 text-zinc-900 font-medium u-focus-ring no-underline text-14"
        style={{ padding: '6px 14px' }}
      >
        {cta}
      </a>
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

export default function ForgottenMoneyStrip({ enabled = false, refreshKey = 0 }) {
  const [data, setData] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await adminFetch('/admin/schedule/forgotten-money');
      setData(res && typeof res === 'object' ? res : null);
    } catch {
      setData(null);
    }
  }, []);

  useEffect(() => {
    if (!enabled) { setData(null); return undefined; }
    load();
    return undefined;
  }, [enabled, refreshKey, load]);

  if (!enabled || !data || !data.totalCount) return null;

  const summary = data.summary || {};
  const stuck = Array.isArray(data.stuckOnSite) ? data.stuckOnSite : [];
  const dropped = Array.isArray(data.droppedBookings) ? data.droppedBookings : [];
  const quotes = Array.isArray(data.forgottenQuotes) ? data.forgottenQuotes : [];
  const stuckUsd = formatUsd(summary.stuckOnSiteUsd);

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

      <div className="mt-3 flex flex-col gap-3">
        <Section title="Dropped confirmed phone bookings" count={summary.droppedBookingsCount}>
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

        <Section title="Unclosed on-site past visits" count={summary.stuckOnSiteCount}>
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

        <Section title="Promised phone quotes still unsent (>24h)" count={summary.forgottenQuotesCount}>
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
    </details>
  );
}
