// admin-ui-standard: v1
// The truck cards. Their words come from shared/truck-cards.cjs, which the PDF reads too.
import { useEffect, useState } from "react";
import { SHEETS, truckCardSheets } from "@truck-cards";
import PdfActions, { fetchPdf } from "../../components/PdfActions";
import { ActionFeedback, Badge, Card, Checkbox, Tab, TabList, Tabs, cn } from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";
import "./truck-cards.css";

const TONES = { warn: "text-warn-fg", alert: "text-alert-fg", good: "text-waves-success", muted: "text-zinc-600" };

function Line({ line }) {
  if (line.badge) return <Badge tone={line.badge}>{line.text}</Badge>;
  const Text = line.strong ? "strong" : "span";
  return (
    <div className={cn(line.note && "truck-card-note", TONES[line.tone])}>
      {line.lead && <><strong>{line.lead}</strong>{" "}</>}
      <Text>{line.text}</Text>
    </div>
  );
}

function CardTable({ columns, rows }) {
  return (
    <div className="overflow-x-auto">
      <table className="truck-card-table">
        <thead><tr>{columns.map(({ title }) => <th key={title}>{title}</th>)}</tr></thead>
        <tbody>
          {rows.map(({ key, cells }) => (
            <tr key={key}>
              {cells.map((lines, i) => {
                const { title, label, wide, two } = columns[i];
                return <td key={title} data-label={label} className={cn(wide && "truck-card-wide", two && "truck-card-two")}>{lines.map((line, n) => <Line key={n} line={line} />)}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Months({ months }) {
  return (
    <div className="truck-card-months">
      {months.map(({ key, month, kind, primary, spots }) => (
        <div key={key} className="truck-card-month">
          <div className="flex items-baseline justify-between gap-2">
            <strong className="text-14 text-zinc-900">{month}</strong>
            <span className="truck-card-kind text-zinc-500">{kind}</span>
          </div>
          <div className="mt-1 font-medium text-zinc-900">{primary}</div>
          {spots && <div className="truck-card-note mt-1 text-zinc-600">{spots}</div>}
        </div>
      ))}
    </div>
  );
}

function Items({ items }) {
  return (
    <ul className="m-0 grid list-none gap-1 p-0 truck-card-small text-zinc-800">
      {items.map(({ key, tags = [], lead, text }) => (
        <li key={key} className="rounded-sm border border-zinc-200 px-2 py-1">
          {tags.map((tag) => <span key={tag.text}><Badge tone={tag.tone}>{tag.text}</Badge>{" "}</span>)}
          <strong>{lead}</strong> {text}
        </li>
      ))}
    </ul>
  );
}

function Block({ block }) {
  return (
    <section>
      {block.heading && <h3 className={cn("truck-card-heading m-0 mb-2 font-semibold", TONES[block.tone])}>{block.heading}</h3>}
      {block.months && <Months months={block.months} />}
      {block.rows && <CardTable columns={block.columns} rows={block.rows} />}
      {block.items && <Items items={block.items} />}
    </section>
  );
}

function CardSheet({ sheet }) {
  return (
    <Card className="truck-card-sheet" data-testid={`truck-card-${sheet.key.replace("_", "-")}`}>
      <div className="truck-card-header">
        <h2 className="text-zinc-900">{sheet.title}</h2>
        {sheet.subtitle && <div className="truck-card-small text-zinc-600">{sheet.subtitle}</div>}
      </div>
      <div className="grid min-w-0 gap-4">{sheet.blocks.map((block, i) => <Block key={i} block={block} />)}</div>
    </Card>
  );
}

function TruckCardsToolbar({ loading, inStockOnly, setInStockOnly, sheet, setSheet, onRefresh }) {
  const name = SHEETS.find(({ key }) => key === sheet).label;
  const path = `/admin/protocols/truck-cards?${new URLSearchParams({ pdf: "1", sheet, ...(inStockOnly && { inStock: "1" }) })}`;
  // min-w-0: the sliding row of sheets is wider than a phone, and a grid item never shrinks below its content.
  return (
    <div className="min-w-0 space-y-3">
      <PdfActions key={path} title={sheet === "all" ? "Truck cards" : `Truck card: ${name}`} getPdf={() => fetchPdf(path)}
        more={[{ key: "refresh", label: "Refresh", loading, onClick: onRefresh }]} />
      <Checkbox data-swipe-free id="truck-cards-in-stock" label="In stock only" checked={inStockOnly} onChange={(e) => setInStockOnly(e.target.checked)} />
      <Tabs variant="section" value={sheet} onValueChange={setSheet}>
        <TabList scrollable aria-label="Truck card sheets">
          {SHEETS.map((s) => <Tab key={s.key} value={s.key}>{s.label}</Tab>)}
        </TabList>
      </Tabs>
    </div>
  );
}

export default function TruckCardsSection() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [sheet, setSheet] = useState("all");
  const [inStockOnly, setInStockOnly] = useState(false);

  const load = () => {
    setLoading(true);
    setError("");
    adminFetch("/admin/protocols/truck-cards")
      .then((res) => res.json().then((body) => {
        if (!res.ok) throw new Error(body?.error || "Could not load truck cards");
        setData(body);
      }))
      .catch((err) => {
        setData(null);
        setError(err.message || "Could not load truck cards");
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  if (error) return <ActionFeedback error onRetry={load}>{error}</ActionFeedback>;
  if (!data) return <p role="status" className="m-0 p-4 text-14 text-ink-secondary">Loading…</p>;

  return (
    <div className="grid min-w-0 gap-4">
      <TruckCardsToolbar loading={loading} inStockOnly={inStockOnly} setInStockOnly={setInStockOnly} sheet={sheet} setSheet={setSheet} onRefresh={load} />
      <div className="min-w-0">{truckCardSheets(data, { sheet, inStockOnly }).map((shown) => <CardSheet key={shown.key} sheet={shown} />)}</div>
    </div>
  );
}
