// admin-ui-standard: v1
// Full-screen picker shown from MobileCheckoutSheet's "Add Item or Discount"
// button. Search appears first,
// then three quick-action rows (Gift Cards, Redeem Rewards, Custom Amount)
// above the full discount list. Tapping a row calls onSelect() with a shape
// the caller turns into a checkout line item.
//
// onSelect payload shapes:
//   Discount: { kind: 'discount', discount }            // full DB row
//   Custom $: { kind: 'custom_amount', label, amount }
//   Custom D: { kind: 'custom_discount', discount_type, amount }

import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import VisitSheet from './VisitSheet';
import { useEffect, useState } from 'react';
import { stackablePresets } from '../../lib/discountStack';
import { ActionFeedback, SearchInput } from '../ui';
import { rankDiscounts } from '../../lib/catalog-search';
import { useStaffRole } from '../../hooks/useStaffRole';
import { Tag, Gift, Star, DollarSign } from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminFetch(path, opts = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...opts.headers,
    },
    ...opts,
  }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
}

function formatAmount(d) {
  const amt = Number(d.amount || 0);
  if (d.discount_type === 'percentage' || d.discount_type === 'variable_percentage') {
    return `${Number.isInteger(amt) ? amt.toFixed(0) : Number(amt.toFixed(2))}%`;
  }
  if (d.discount_type === 'fixed_amount' || d.discount_type === 'variable_amount') {
    return `−$${amt.toFixed(2)}`;
  }
  if (d.discount_type === 'free_service') return 'Free';
  return amt ? String(amt) : '—';
}

const QuickRow = ({ icon, label, onClick, disabled }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="visit-sheet-option u-focus-ring disabled:opacity-60 disabled:cursor-not-allowed"
  >
    <div
      className="visit-sheet-icon"
      aria-hidden
    >
      {icon}
    </div>
    <div className="flex-1 min-w-0 font-medium text-inherit" style={{ fontSize: 15 }}>{label}</div>
  </button>
);

function useSavedDiscounts(enabled) {
  const [discounts, setDiscounts] = useState([]);
  const [loading, setLoading] = useState(enabled);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    adminFetch('/admin/discounts')
      .then((d) => setDiscounts(Array.isArray(d) ? d : (d.discounts || [])))
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, [enabled]);
  return { discounts, loading, failed };
}

export default function MobileItemDiscountPickerSheet({
  desktopVisible = false, onClose, onSelect, chosenDiscounts = [] }) {
  const { ask, dialog } = useAdminDialogs();
  const isStaffAdmin = useStaffRole() === 'admin';
  const { discounts, loading, failed } = useSavedDiscounts(isStaffAdmin);
  const [query, setQuery] = useState('');

  const handleCustomAmount = async () => {
    const input = await ask(isStaffAdmin ? 'Enter a negative amount for a discount.' : 'Enter the item amount.', {
      input: 'Amount ($)', inputMode: isStaffAdmin ? 'text' : 'decimal', confirmLabel: 'Continue',
    });
    if (input == null) return;
    const amt = Number(input);
    if (!Number.isFinite(amt) || amt === 0) return;
    if (!isStaffAdmin && (amt < 0 || amt > 5000)) return;
    const fallback = amt < 0 ? 'Custom Discount' : 'Custom Item';
    const label = await ask('This label appears on the invoice.', {
      input: 'Label', value: fallback, optional: true, confirmLabel: 'Add item',
    });
    if (label == null) return;
    onSelect?.({ kind: 'custom_amount', label: label || fallback, amount: amt });
  };

  const handleCustomDiscount = async (type) => {
    const input = await ask(type === 'percent' ? 'Enter a percentage up to 100.' : 'Enter the amount to take off.', {
      input: type === 'percent' ? 'Discount (%)' : 'Discount ($)', inputMode: 'decimal', confirmLabel: 'Add discount',
    });
    if (input == null) return;
    const amt = Number(input);
    if (!Number.isFinite(amt) || amt <= 0 || (type === 'percent' && amt > 100)) return;
    onSelect?.({
      kind: 'custom_discount',
      discount_type: type === 'percent' ? 'percentage' : 'fixed_amount',
      amount: amt,
    });
  };

  // One WaveGuard tier per checkout: a tier already on the sheet hides the
  // other tiers here (the mint endpoint refuses the combination regardless).
  const chosenRows = chosenDiscounts
    .map((c) => discounts.find((d) => String(d.id) === String(c.discount_id)) || c)
    .filter(Boolean);
  const activeDiscounts = rankDiscounts(
    stackablePresets(
      discounts
        .filter((d) => d.is_active !== false)
        .filter((d) => d.show_in_invoices !== false),
      chosenRows,
    ),
    query,
    formatAmount,
  );

  return (
    <VisitSheet title="Add Item or Discount" onClose={onClose}
      className={`z-[110] overflow-y-auto ${desktopVisible ? '' : 'md:hidden'}`}>
      {dialog}
      <div className="px-4 pt-4 pb-[calc(140px+env(safe-area-inset-bottom,0px))] mx-auto" style={{ maxWidth: 640 }}>
        <SearchInput
          className="mb-3"
          inputMode="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search"
        />

        <div className="visit-sheet-panel">
          {/* Quick-action rows (match reference grayed-out treatment) */}
          <QuickRow
            icon={<Gift size={22} strokeWidth={1.75} />}
            label="Gift Cards"
            disabled
            onClick={() => {}}
          />
          <QuickRow
            icon={<Star size={22} strokeWidth={1.75} />}
            label="Redeem Rewards"
            disabled
            onClick={() => {}}
          />
          <QuickRow
            icon={<DollarSign size={22} strokeWidth={1.75} />}
            label="Custom Amount"
            onClick={handleCustomAmount}
          />

          {/* Custom discount rows (admin-only — server rejects technician custom discounts without an approved discount_id) */}
          {isStaffAdmin && (
            <>
              <button
                type="button"
                onClick={() => handleCustomDiscount('dollar')}
                className="visit-sheet-option u-focus-ring"
              >
                <div className="visit-sheet-icon" aria-hidden>
                  <Tag size={22} strokeWidth={1.75} />
                </div>
                <div className="flex-1 min-w-0 font-medium text-inherit" style={{ fontSize: 15 }}>Custom Discount</div>
                <div className="visit-sheet-muted" style={{ fontSize: 14 }}>Variable $</div>
              </button>
              <button
                type="button"
                onClick={() => handleCustomDiscount('percent')}
                className="visit-sheet-option u-focus-ring"
              >
                <div className="visit-sheet-icon" aria-hidden>
                  <Tag size={22} strokeWidth={1.75} />
                </div>
                <div className="flex-1 min-w-0 font-medium text-inherit" style={{ fontSize: 15 }}>Custom Discount</div>
                <div className="visit-sheet-muted" style={{ fontSize: 14 }}>Variable %</div>
              </button>
            </>
          )}

          {/* Library discounts (office-only — server rejects technician discounts during field checkout) */}
          {failed && <ActionFeedback error className="p-4">Saved discounts could not be loaded. Close and reopen to try again.</ActionFeedback>}
          {isStaffAdmin && (loading ? (
            <div className="p-10 text-center visit-sheet-muted" style={{ fontSize: 14 }}>Loading…</div>
          ) : activeDiscounts.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => onSelect?.({ kind: 'discount', discount: d })}
              className="visit-sheet-option u-focus-ring"
            >
              <div className="visit-sheet-icon" aria-hidden>
                <Tag size={22} strokeWidth={1.75} />
              </div>
              <div className="flex-1 min-w-0 font-medium text-inherit break-words" style={{ fontSize: 15 }}>{d.name}</div>
              <div className="u-nums font-medium text-inherit shrink-0" style={{ fontSize: 14 }}>{formatAmount(d)}</div>
            </button>
          )))}
        </div>
      </div>
    </VisitSheet>
  );
}
