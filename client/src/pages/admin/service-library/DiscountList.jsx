// admin-ui-standard: v1
import { useEffect } from "react";
import { ChevronRight } from "lucide-react";
import { ActionFeedback, Card, SearchInput } from "../../../components/ui";
import { rankDiscounts } from "../../../lib/catalog-search";

const RULES = [
  ["requires_military", "Military"],
  ["requires_senior", "Senior"],
  ["requires_multi_home", "Multi-home"],
  ["requires_new_customer", "New"],
  ["requires_prepayment", "Prepay"],
  ["requires_referral", "Referral"],
];

// What a discount takes off: 15%, −$12.50, or Free.
export function discountAmount(discount) {
  const amount = Number(discount.amount || 0);
  if (discount.discount_type === "free_service") return "Free";
  if (!amount) return discount.discount_type.includes("percentage") ? "Any percent" : "Any amount";
  if (discount.discount_type.includes("percentage")) return `${Number(amount.toFixed(2))}%`;
  return `−$${amount.toFixed(2)}`;
}

// One line of facts: off, what it takes off, who gets it, how it stacks, and how much it was used.
function discountFacts(discount) {
  return [
    discount.is_active === false && "Off",
    discount.discount_type.startsWith("variable") && Number(discount.amount) > 0 && "Variable",
    discountAmount(discount),
    ...RULES.filter(([key]) => discount[key]).map(([, label]) => label),
    discount.requires_waveguard_tier,
    discount.stack_group && `Stack ${discount.stack_group}`,
    discount.is_auto_apply && "Auto",
    discount.times_applied > 0 && `Used ${discount.times_applied}`,
    discount.times_applied > 0 && `$${Number(discount.total_discount_given || 0).toFixed(2)} given`,
  ]
    .filter(Boolean)
    .join(", ");
}

function DiscountRow({ discount, onOpen }) {
  return (
    <button
      type="button"
      id={`discount-${discount.id}`}
      onClick={() => onOpen(String(discount.id))}
      className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-[var(--surface-hover)] u-focus-ring"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary">{discount.name}</span>
        <span className="u-nums mt-1 block text-14 text-ink-secondary">{discountFacts(discount)}</span>
      </span>
      <ChevronRight size={20} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-ink-secondary" />
    </button>
  );
}

const offLast = (a, b) => (a.is_active === false) - (b.is_active === false) || String(a.name).localeCompare(String(b.name));

// One list of discounts at every width: those that are on first, then those that are off. Search
// covers every discount, so one that is off can be found and switched back on in its form.
export default function DiscountList({ discounts, loading, error, onRetry, query, onQuery, onOpen, returnTo }) {
  const found = rankDiscounts([...discounts].sort(offLast), query, discountAmount);
  // Back from a discount: the list shows the same row again, not its top.
  useEffect(() => {
    const row = document.getElementById(`discount-${returnTo}`);
    row?.scrollIntoView?.({ block: "center", behavior: "instant" });
    row?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="grid gap-4">
      <SearchInput value={query} onChange={(event) => onQuery(event.target.value)} aria-label="Search discounts" />
      {error && (
        <ActionFeedback error onRetry={onRetry}>
          Discounts unavailable: {error}
        </ActionFeedback>
      )}
      {!error && !found.length && (
        <p className="m-0 py-8 text-center text-14 text-ink-secondary" role="status">
          {loading ? "Loading discounts…" : "No discounts found"}
        </p>
      )}
      {found.length > 0 && (
        <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden">
          {found.map((discount) => (
            <DiscountRow key={discount.id} discount={discount} onOpen={onOpen} />
          ))}
        </Card>
      )}
    </div>
  );
}
