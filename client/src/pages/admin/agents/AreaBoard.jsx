// admin-ui-standard: v1
import React from "react";
import { Badge, Card, Table, TBody, TD, TH, THead, TR, cn } from "../../../components/ui";
import { nf, pct, usd } from "./Metric";

// The Overview's first screen: one row per product area with the window's
// numbers, as GET /admin/agents/control/areas sends them. A row opens that
// area's lanes. The lane count and the change against the prior window join
// at desktop width. The only red is the badge on an area the server says
// needs attention.

const WIDE = "hidden md:table-cell";
// Number columns sit closer together on a phone, so an area name keeps one line beside three of them.
const NUMBER = "px-2 last:pr-3 md:px-3";

function change(delta) {
  if (!delta) return null;
  return `${delta.calls > 0 ? "+" : ""}${nf.format(delta.calls)}`;
}

const COLUMNS = [
  { key: "lanes", label: "Lanes", className: WIDE, value: (a) => nf.format(a.lanes) },
  { key: "calls", label: "Calls", value: (a) => nf.format(a.calls) },
  { key: "change", label: "Change", className: WIDE, value: (a) => change(a.deltaVsPrior) },
  { key: "errors", label: "Errors", value: (a) => pct(a.okRate == null ? null : 1 - a.okRate) },
  { key: "cost", label: "Cost", value: (a) => usd(a.estCostUsd) },
];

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
          <Badge tone="alert" dot className="ml-2 whitespace-nowrap">
            Needs attention
          </Badge>
        ) : null}
      </TD>
      {columns.map((c) => (
        <TD key={c.key} align="right" nums className={cn("whitespace-nowrap", NUMBER, c.className)}>
          {c.value(area) ?? "—"}
        </TD>
      ))}
    </TR>
  );
}

// `costed` is false while cost tracking is off: the column is left out, never shown empty.
export default function AreaBoard({ areas, costed, onOpen }) {
  const columns = COLUMNS.filter((c) => costed || c.key !== "cost");
  return (
    <Card className="overflow-hidden">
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
    </Card>
  );
}
