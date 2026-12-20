// Shared by the technician estimate sheet, saved estimates and their controls.

export const INK = 'var(--tf-ink, #1b2c5b)';
const BODY = 'var(--tf-body, #111827)';
export const MUTED = 'var(--tf-muted, #334155)';
export const LINE = 'var(--tf-line-strong, #bfd2e2)';

export const s = {
  label: { display: 'block', fontSize: 14, fontWeight: 600, color: INK, marginBottom: 6 },
  input: {
    width: '100%', padding: '10px 12px', borderRadius: 10, border: `1px solid ${LINE}`, fontSize: 16,
    color: BODY, marginBottom: 10, background: 'var(--tf-surface, #ffffff)', boxSizing: 'border-box', minHeight: 48,
  },
  card: {
    background: 'var(--tfx-bg, #f3f7fa)', border: '1px solid var(--tf-line, #d7e4ef)', borderRadius: 14,
    padding: 14, marginBottom: 14, color: BODY, overflowWrap: 'anywhere',
  },
  primary: {
    width: '100%', minHeight: 48, padding: '10px 14px', borderRadius: 10, border: '1px solid var(--tf-gold-border, #e0bd00)',
    background: 'var(--tf-gold, #ffd700)', color: 'var(--tf-gold-ink, #04395e)', fontSize: 16, fontWeight: 700,
    cursor: 'pointer', marginBottom: 10, boxSizing: 'border-box',
  },
  secondary: {
    width: '100%', minHeight: 48, padding: '10px 14px', borderRadius: 10, border: `1px solid ${LINE}`,
    background: 'var(--tf-surface, #ffffff)', color: INK, fontSize: 14, fontWeight: 600, cursor: 'pointer',
    marginBottom: 10, boxSizing: 'border-box',
  },
  small: {
    minHeight: 48, minWidth: 48, padding: '0 12px', borderRadius: 10, border: `1px solid ${LINE}`,
    background: 'var(--tf-surface, #ffffff)', color: INK, fontSize: 14, fontWeight: 600, cursor: 'pointer', flexShrink: 0,
  },
  row: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', fontSize: 14, color: BODY, flexWrap: 'wrap' },
  muted: { fontSize: 14, color: MUTED, margin: '4px 0 0', overflowWrap: 'anywhere' },
  notice: { padding: '10px 12px', margin: '0 0 14px', borderRadius: 10, background: 'var(--tfx-amber-tint, #fef3c7)', color: 'var(--tfx-amber, #78350f)', fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' },
  error: { padding: '10px 12px', margin: '0 0 14px', borderRadius: 10, background: 'var(--tfx-red-bg, #fee2e2)', color: 'var(--tfx-red, #991b1b)', fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' },
};

// "$45.00 a month · $540.00 a year", leaving out a total that is zero.
export const totalsWords = (quote) => [
  [quote.monthlyTotal, 'a month'], [quote.annualTotal, 'a year'], [quote.oneTimeTotal, 'one time'],
].filter(([value]) => Number(value) > 0).map(([value, unit]) => `${money(value)} ${unit}`).join(' · ') || 'No total';

export const money = (value) => Number(value || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

const STATUS_WORDS = {
  draft: 'Draft', sent: 'Sent', viewed: 'Viewed', accepted: 'Accepted', declined: 'Declined', expired: 'Expired',
  scheduled: 'Scheduled', send_failed: 'Send failed',
};
export const statusWords = (status) => STATUS_WORDS[status]
  || (String(status || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) || 'Draft');

export function LineList({ lines }) {
  return (
    <div>
      {(lines || []).map((line, i) => (
        <div key={`${line.label}-${i}`} style={s.row}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {line.label}
            {line.priceRaised === true && Number(line.priceRaiseAmount) > 0 && (
              <span style={{ display: 'block', fontSize: 14, color: MUTED }}>
                {line.oneTime !== undefined
                  ? `Raised +${money(line.priceRaiseAmount)}`
                  : `List raised +${money(line.priceRaiseAmount)} / visit`}
              </span>
            )}
          </span>
          <span style={{ textAlign: 'right', maxWidth: '100%', marginLeft: 'auto' }}>
            {line.oneTime !== undefined ? (
              `${money(line.oneTime)} one time`
            ) : (
              <>
                {money(line.monthly)} a month
                {Number(line.perApp) > 0 && (
                  <span style={{ display: 'block', color: MUTED }}>{money(line.perApp)} per visit</span>
                )}
                <span style={{ display: 'block', color: MUTED }}>{money(line.annual)} a year</span>
              </>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

export function Totals({ quote }) {
  return (
    <div style={{ borderTop: '1px solid var(--tf-line, #d7e4ef)', marginTop: 8, paddingTop: 8 }}>
      <div style={s.row}><span>Monthly total</span><strong style={{ color: INK }}>{money(quote.monthlyTotal)}</strong></div>
      <div style={s.row}><span>Yearly total</span><strong style={{ color: INK }}>{money(quote.annualTotal)}</strong></div>
      <div style={s.row}><span>One-time total</span><strong style={{ color: INK }}>{money(quote.oneTimeTotal)}</strong></div>
    </div>
  );
}
