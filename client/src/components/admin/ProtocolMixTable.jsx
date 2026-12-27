import { ChevronDown } from "lucide-react";
import React from "react";
import { mixTable } from "../../lib/protocol-mix-amounts";
import { formatGenericTag } from "../../lib/approved-product-generics";
import { useProductWarnings } from "../ProductWarnings";

function productMatchForRow(row, products) {
  if (row && Object.prototype.hasOwnProperty.call(row, "productId")) {
    return row.productId ? products.find((p) => String(p?.id) === String(row.productId)) || null : null;
  }
  const target = String(row?.product || "").trim().toLowerCase();
  if (!target) return null;
  const exactMatches = products.filter(
    (p) => String(p?.name || "").trim().toLowerCase() === target,
  );
  return exactMatches.length === 1 ? exactMatches[0] : null;
}

function sprayFieldsForRow(match, spray) {
  if (match) {
    return {
      isHold: match.verdict === "hold",
      reason: match.verdict !== "ok" ? match.verdictReason : null,
      action: match.verdictAction,
      note: match.amountNote,
    };
  }
  if (spray) {
    return {
      isHold: spray.verdict === "hold",
      reason: spray.verdict && spray.verdict !== "ok" ? spray.reason : null,
      action: spray.action,
      note: null,
    };
  }
  return null;
}

const limitLines = (row, fields) => [row?.labelWarning, fields?.note];

// `productWarnings` false: the spray check and the sprayer only, and no label or amount warning.
export function rowWarningInfo(row, products, productWarnings = true) {
  const liveCard = Array.isArray(products);
  const match = liveCard ? productMatchForRow(row, products) : null;
  const fields = sprayFieldsForRow(match, row?.sprayCheck);
  const missingCheck = liveCard && !fields && !row?.labelRateMissing && Boolean(row?.perGallon || row?.dose);
  const rawParts = [
    ...(productWarnings ? limitLines(row, fields) : []),
    ...(Array.isArray(row?.calibrationWarnings) ? row.calibrationWarnings : []),
    fields?.reason,
    fields?.action,
    missingCheck ? "Product check unavailable on this Job Card — verify spray check and label before mixing." : null,
  ]
    .map((s) => String(s || "").trim())
    .filter(Boolean);
  const parts = rawParts.filter(
    (s, i) => !rawParts.some((other, j) => j !== i && (other === s ? j < i : other.includes(s))),
  );
  return parts.length ? { isHold: Boolean(fields?.isHold), text: parts.join(" · ") } : null;
}

// Two layouts from one table: stacked rows on a phone and in the stop panel (`stacked`), columns on a wide page.
const STACKED = { table: "block", head: "hidden", body: "block", row: "block py-2", cell: "block px-3 py-0.5", label: "text-ink-secondary", none: "hidden" };
const WIDE = {
  table: "block md:table", head: "hidden md:table-header-group", body: "block md:table-row-group", row: "block py-2 md:table-row md:py-0",
  cell: "block px-3 py-0.5 md:table-cell md:py-1.5", label: "text-ink-secondary md:hidden", none: "hidden md:table-cell",
};

function RowWarning({ row, products }) {
  const warning = rowWarningInfo(row, products, useProductWarnings());
  if (!warning) return null;
  return (
    <div role="alert" className={warning.isHold ? "text-alert-fg font-medium" : "text-warn-fg font-medium"}>
      Warning: {warning.text}
    </div>
  );
}

// Placement and limit wording, one tap away; amounts and warnings never are.
function RowNotes({ row }) {
  if (!row.note && !row.limit) return null;
  return (
    <details className="group">
      <summary className="cursor-pointer min-h-11 flex items-center u-focus-ring">Notes and limits<ChevronDown size={16} aria-hidden="true" className="ml-1 group-open:rotate-180" /></summary>
      {row.note ? <div>{row.note}</div> : null}
      {row.limit ? <div>{row.limit}</div> : null}
    </details>
  );
}

// The card's mix amounts: one row per product, one column per sprayer the card uses. `sprayers`: the card's own tanks
// (Tree & Shrub), else the pest cards' three. A row's `condition` is the visit's own "only if" line.
export default function ProtocolMixTable({ mixRates, sprayers, products = null, stacked = false }) {
  const { rows, columns } = mixTable(mixRates, sprayers);
  if (!rows.length) return null;
  const c = stacked ? STACKED : WIDE;
  return (
    <div className="mb-3 rounded-sm border-hairline border-zinc-200 overflow-hidden">
      <div className="text-14 font-medium text-ink-secondary px-3 py-1.5 bg-zinc-50 border-b border-hairline border-zinc-200">
        Mix Amounts
      </div>
      <table className={`w-full text-14 text-ink-primary ${c.table}`}>
        <thead className={c.head}>
          <tr className="text-left text-ink-secondary">
            <th scope="col" className="px-3 py-1.5 font-medium">Product</th>
            {columns.map((column) => (
              <th key={column.key} scope="col" className="px-3 py-1.5 font-medium whitespace-nowrap">{column.label}</th>
            ))}
            <th scope="col" className="px-3 py-1.5 font-medium">Spray volume, placement, limit</th>
          </tr>
        </thead>
        <tbody className={c.body}>
          {rows.map((row, index) => (
            <tr key={`${row.product}-${index}`} className={`border-t border-hairline border-zinc-100 align-top ${c.row}`}>
              <th scope="row" className={`text-left font-normal ${c.cell}`}>
                <div className="font-medium">
                  {row.product}
                  {row.generic ? <span className="font-normal text-ink-secondary">{formatGenericTag(row.generic)}</span> : null}
                </div>
                {row.condition ? <div>{row.condition}</div> : null}
                <div className="text-ink-secondary">{row.where}</div>
              </th>
              {columns.map((column) => (
                <td key={column.key} className={`u-nums whitespace-nowrap ${row.amounts[column.key] ? c.cell : `px-3 py-1.5 ${c.none}`}`}>
                  {row.amounts[column.key] ? <span className={c.label}>{column.label}: </span> : null}
                  <span className="font-medium">{row.amounts[column.key] || "—"}</span>
                </td>
              ))}
              <td className={`text-ink-secondary ${c.cell}`}>
                <RowWarning row={row} products={products} />
                {row.labelRateMissing ? <div className="text-alert-fg">Label rate not on file</div> : null}
                {row.dose ? <div className="font-medium text-ink-primary">{row.dose}</div> : null}
                {row.spreader?.text ? <div className="font-medium text-ink-primary">{row.spreader.text}</div> : null}
                {row.sprayVolume ? <div>{row.sprayVolume}</div> : null}
                <RowNotes row={row} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
