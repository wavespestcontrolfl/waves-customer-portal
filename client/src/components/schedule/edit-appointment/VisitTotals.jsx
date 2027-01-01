// admin-ui-standard: v1
import { Button } from '../../ui';

const Problem = ({ children }) => <div className="text-14 text-alert-fg">{children}</div>;

// Whether the server has confirmed the totals this save would produce. One state shows at a time.
function PreviewState({ stackingUnconfirmed, onRetryStacking, previewError, previewBlocksSave }) {
  if (stackingUnconfirmed) {
    return (
      <div className="flex items-center justify-between gap-3">
        <Problem>Could not confirm how multiple discounts combine. Retry before saving.</Problem>
        <Button className="min-w-[88px] shrink-0" onClick={onRetryStacking}>Retry</Button>
      </div>
    );
  }
  if (previewError) {
    return (
      <Problem>
        Could not confirm the totals this save would produce: {previewError}.{' '}
        {previewBlocksSave
          ? 'Edit a discount field to retry, or reload before saving.'
          : 'This save changes no pricing, so it can still be saved; the stored totals are kept as they are.'}
      </Problem>
    );
  }
  return previewBlocksSave ? <div className="text-14 text-ink-secondary">Confirming totals with the server…</div> : null;
}

export function MoneyNotices({ invalidPrice, visitPriceMissing, linePriceMissing, ...preview }) {
  return (
    <>
      <PreviewState {...preview} />
      {invalidPrice && <Problem>A price must be a number of $0 or more. Fix the price before saving.</Problem>}
      {visitPriceMissing && <Problem>Enter the visit price to change or remove its discount.</Problem>}
      {linePriceMissing && (
        <Problem>A line has a discount selected but no price. Enter a price for that line, or remove the discount, before saving.</Problem>
      )}
    </>
  );
}

const Row = ({ label, children, className = 'text-14' }) => (
  <div className={`flex justify-between gap-4 ${className}`}>
    <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    <strong className="u-nums shrink-0 text-right font-medium">{children}</strong>
  </div>
);
const Note = ({ children }) => <div className="text-14 text-ink-secondary">{children}</div>;

// A missing number is never shown as zero: "—" when it is unknown or failed, "Not priced" when the server confirmed
// there is no price, "Confirming…" while the server has not answered.
function totalText({ total, previewFailed, confirmedUnpriced }) {
  if (total != null) return `$${total.toFixed(2)}`;
  if (previewFailed) return '—';
  return confirmedUnpriced ? 'Not priced' : 'Confirming…';
}

export function VisitTotals({ subtotal, subtotalUnknown, discountRows, percentExclusionsUnknown, notDiscounted, total, previewFailed, confirmedUnpriced }) {
  return (
    <div className="space-y-2 border-t border-hairline border-zinc-200 pt-4 text-ink-primary">
      <Row label="Subtotal">{subtotalUnknown ? '—' : `$${subtotal.toFixed(2)}`}</Row>
      {subtotalUnknown && <Note>Original price not recorded</Note>}
      {discountRows.map((row, i) => <Row key={i} label={row.name}>{`($${row.dollars.toFixed(2)})`}</Row>)}
      {percentExclusionsUnknown && (
        <Note>
          Live service catalog unavailable. Lines whose percentage exclusion is unknown (e.g. rodent bait) are withheld from
          this preview. The server applies the live rules on save.
        </Note>
      )}
      {notDiscounted.length > 0 && <Note>{`Not discounted: ${notDiscounted.map((l) => l.serviceType || 'add-on').join(', ')}`}</Note>}
      <Row label="Total" className="border-t border-hairline border-zinc-200 pt-2 text-16 font-medium">
        {totalText({ total, previewFailed, confirmedUnpriced })}
      </Row>
    </div>
  );
}
