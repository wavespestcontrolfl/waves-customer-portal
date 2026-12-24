// admin-ui-standard: v1
import React from "react";
import { Exhibit } from "../../../components/dashboard/exhibits";
import { agentsTitle } from "../../../lib/teamHeadlines";
import { Badge, Table, TBody, TD, TH, THead, TR, cn } from "../../../components/ui";
import { nf, pct, usd } from "./Metric";

// The Overview's first screen: one row per product area with the window's
// numbers, as GET /admin/agents/control/areas sends them. A row opens that
// area's lanes. The lane count and the change against the prior window join
// at desktop width. Red is for errors and for the badge on an area the server says
// needs attention.

const WIDE = "hidden md:table-cell";
// Number columns sit closer together on a phone, so an area name keeps one line beside three of them.
const NUMBER = "px-1.5 md:px-3";

const errorRate = (area) => (area.okRate == null ? null : 1 - area.okRate);
// Null while any call has no known price: the total leaves that call out, so dividing by every call would read as cheap.
const fullCost = (area) => (area.unpricedCalls > 0 ? null : area.estCostUsd);
const perCall = (area) => (area.calls > 0 && fullCost(area) != null ? fullCost(area) / area.calls : null);
const cents = (amount) => (amount == null || amount >= 1 ? usd(amount) : `${(amount * 100).toFixed(1)}¢`);

function change(delta) {
  if (!delta) return null;
  return `${delta.calls > 0 ? "+" : ""}${nf.format(delta.calls)}`;
}

// A shaded cell is darker the higher its number is among the areas; only errors are red.
const COLUMNS = [
  { key: "lanes", label: "Lanes", className: WIDE, value: (a) => nf.format(a.lanes) },
  { key: "calls", label: "Calls", shade: "var(--waves-sky)", amount: (a) => a.calls, value: (a) => nf.format(a.calls) },
  { key: "change", label: "Change", className: WIDE, value: (a) => change(a.deltaVsPrior) },
  { key: "cost", label: "Cost", costed: true, shade: "var(--waves-sky)", amount: (a) => a.estCostUsd, value: (a) => usd(a.estCostUsd) },
  { key: "each", label: "Per call", costed: true, shade: "var(--waves-sky)", amount: perCall, value: (a) => cents(perCall(a)) },
  { key: "errors", label: "Errors", shade: "var(--waves-ring-alert)", amount: errorRate, value: (a) => pct(errorRate(a)) },
];

const shaded = (column, area, most) => {
  const amount = column.shade && column.amount(area);
  if (!amount || !most) return undefined;
  return { backgroundColor: `color-mix(in srgb, ${column.shade} ${Math.round(4 + (amount / most) * 36)}%, transparent)` };
};

function AreaRow({ area, columns, onOpen }) {
  const attention = Object.values(area.attention || {}).some((count) => count > 0);
  return (
    <TR className="cursor-pointer" data-area={area.key} onClick={() => onOpen(area.key)}>
      <TD className="w-full">
        {/* The button gives the row a keyboard and screen-reader way in; its click reaches the row's handler. */}
        <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-left text-14 font-medium text-zinc-900 u-focus-ring">
          {area.label}
        </button>
        {attention ? (
          <Badge tone="alert" dot className="whitespace-nowrap max-md:flex md:ml-2">
            Needs attention
          </Badge>
        ) : null}
      </TD>
      {columns.map((c, i) => (
        <TD key={c.key} align="right" nums className={cn("relative whitespace-nowrap", NUMBER, c.className)}>
          <span aria-hidden="true" className="waves-chart-pop absolute inset-px" style={{ ...shaded(c, area, c.most), animationDelay: `${i * 60}ms` }} />
          <span className="relative">{c.value(area) ?? "—"}</span>
        </TD>
      ))}
    </TR>
  );
}

const headline = (areas, costed) => agentsTitle({
  costed,
  rows: areas.map((a) => ({
    label: a.label, calls: a.calls, cost: fullCost(a), perCall: perCall(a),
    errorPct: Math.round((errorRate(a) || 0) * 100),
  })),
});

// `costed` is false while cost tracking is off: the column is left out, never shown empty.
export default function AreaBoard({ areas, costed, onOpen }) {
  const columns = COLUMNS.filter((c) => costed || !c.costed)
    .map((c) => ({ ...c, most: c.shade ? Math.max(0, ...areas.map((a) => c.amount(a) || 0)) : 0 }));
  return (
    <Exhibit title={headline(areas, costed)}>
      <div className="max-md:-mx-4">
        <Table aria-label="Product areas">
          <THead>
            <TR>
              <TH scope="col">Area</TH>
              {columns.map((c) => (
                <TH key={c.key} scope="col" align="right" className={cn(NUMBER, c.className)}>
                  {c.label}
                </TH>
              ))}
            </TR>
          </THead>
          <TBody>
            {areas.map((a) => (
              <AreaRow key={a.key} area={a} columns={columns} onOpen={onOpen} />
            ))}
          </TBody>
        </Table>
      </div>
    </Exhibit>
  );
}
