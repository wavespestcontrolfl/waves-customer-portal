import { COLORS as B, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE as SHELL } from '../../theme-customer';
import { PortalRow } from './PortalRow';

// Home: the three things people do most, under the next visit.
export function HomeShortcuts({ items }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, auto)', gap: 8 }}>
      {items.map((item) => (
        <button key={item.label} type="button" onClick={item.action} data-glass="chip" style={{
          minHeight: 48, padding: 6, borderRadius: 10, border: `1px solid ${SHELL.border}`, background: 'rgba(255,255,255,0.55)',
          color: B.glassNavy, fontSize: 14, fontWeight: 600, lineHeight: 1.2, fontFamily: FONTS.body, cursor: 'pointer', position: 'relative',
        }}>{item.label}</button>
      ))}
    </div>
  );
}

// Home: what is owed and how the plan bills. The whole row opens Billing, or
// tries again when the balance could not load.
export function HomeBalanceRow({ status, balance, billingLine, onOpenBilling, onRetry }) {
  if (status === 'error') return <PortalRow first label="Balance" sub="We could not load your balance." value="Try again" onClick={onRetry} />;
  if (status !== 'ready') return <PortalRow first label="Balance" sub={billingLine} value="Checking…" onClick={onOpenBilling} />;
  const due = balance > 0;
  return (
    <PortalRow first label={due ? 'Balance due' : 'Balance'} sub={billingLine}
      value={`$${balance.toFixed(2)}`} valueColor={due ? '#9A3412' : undefined} onClick={onOpenBilling} />
  );
}
