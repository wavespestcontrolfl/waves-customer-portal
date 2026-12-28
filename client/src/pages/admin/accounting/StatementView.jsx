// admin-ui-standard: v1
import React, { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { ActionFeedback, Card, cn } from "../../../components/ui";
import useIsMobile from "../../../hooks/useIsMobile";
import { keepWords } from "../tax-slides";
import { formatCents } from "./api";
import { AccountRow, DisclosureRow, FigureRow } from "./LedgerRows";

const percentOf = (cents, revenue) => (revenue > 0 ? `${((cents / revenue) * 100).toFixed(1)}%` : null);

function RevenueSplit({ parts, revenue }) {
  return (
    <div className="min-w-0 flex-1 basis-80">
      <div aria-hidden className="flex gap-[3px]">
        {parts.filter((part) => part.cents > 0).map((part) => (
          <div key={part.name} className={cn("h-3.5 min-w-[3px] rounded-xs", part.tone)} style={{ width: `${(part.cents / revenue) * 100}%` }} />
        ))}
      </div>
      <ul className="m-0 mt-2 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-14">
        {parts.map((part) => (
          <li key={part.name} className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span aria-hidden className={cn("h-2.5 w-2.5 rounded-[3px]", part.tone)} />
            {part.name} <span className="font-medium text-[var(--text-primary)] u-nums">{percentOf(part.cents, revenue)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function StatementSummary({ model }) {
  return (
    <Card className="space-y-3 p-4">
      {model.split ? <h2 className="m-0 text-22 font-semibold leading-tight text-[var(--waves-navy)]">{keepWords({ revenue: model.revenue, profit: model.amount }).say}</h2> : null}
      <div className="flex flex-wrap items-center gap-x-10 gap-y-4">
        <div>
          <div className="text-14 text-[var(--text-secondary)]">{model.headline}</div>
          <div className="u-nums text-28 font-semibold text-[var(--waves-navy)]">{formatCents(model.amount)}</div>
          <div className="text-14 text-[var(--text-secondary)] u-nums">{model.dates}</div>
          {model.status ? <div className="text-14 text-[var(--text-secondary)]">{model.status}</div> : null}
        </div>
        {model.split ? <RevenueSplit parts={model.split} revenue={model.revenue} /> : null}
      </div>
      {model.alerts?.length ? (
        <ul role="alert" className="m-0 list-none space-y-1 p-0 text-14 font-medium text-alert-fg">
          {model.alerts.map((alert) => (
            <li key={alert} className="flex items-start gap-1.5">
              <AlertTriangle size={16} strokeWidth={1.9} aria-hidden className="mt-0.5 shrink-0" />{alert}
            </li>
          ))}
        </ul>
      ) : null}
    </Card>
  );
}

function GroupRow({ row, share, onOpenAccount }) {
  const figures = {
    title: row.name,
    meta: [row.code, row.note].filter(Boolean).join(", "),
    amount: row.text ?? formatCents(row.amount_cents),
    share,
  };
  if (row.id && onOpenAccount) return <AccountRow {...figures} onOpen={() => onOpenAccount(row)} />;
  return <FigureRow {...figures} indent />;
}

export function StatementFeedback({ ready, data, error, onRetry }) {
  if (!ready) return <ActionFeedback>Choose the dates to see this statement.</ActionFeedback>;
  if (error) return <ActionFeedback error onRetry={onRetry}>{error}</ActionFeedback>;
  return data ? null : <ActionFeedback>Loading statement...</ActionFeedback>;
}

// Mount with a key per statement, so its open sections start fresh.
export default function StatementView({ model, onOpenAccount }) {
  const mobile = useIsMobile();
  const [toggled, setToggled] = useState({});
  const isOpen = (name) => toggled[name] ?? !mobile;
  return (
    <div className="space-y-3">
      <StatementSummary model={model} />
      <Card className="overflow-hidden">
        {model.blocks.map((block) => {
          const share = percentOf(block.amount, model.revenue);
          const amount = block.text ?? formatCents(block.amount);
          if (block.kind !== "group") {
            return <FigureRow key={block.name} title={block.name} amount={amount} share={share} highlight={block.kind === "sum"} />;
          }
          return (
            <DisclosureRow
              key={block.name}
              title={block.name}
              amount={amount}
              share={share}
              open={isOpen(block.name)}
              onToggle={() => setToggled({ ...toggled, [block.name]: !isOpen(block.name) })}
            >
              {block.rows.length === 0 ? <FigureRow title="Nothing in this period" indent /> : null}
              {block.rows.map((row) => (
                <GroupRow key={row.id || row.code || row.name} row={row} share={percentOf(row.amount_cents, model.revenue)} onOpenAccount={onOpenAccount} />
              ))}
            </DisclosureRow>
          );
        })}
      </Card>
    </div>
  );
}
