import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Printer, RefreshCw } from "lucide-react";
import { Badge, Button, Card, CardBody, Checkbox } from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";
import "./truck-cards.css";

const SHEETS = [
  { key: "all", label: "All sheets" },
  { key: "lawn", label: "Lawn v13" },
  { key: "spreader", label: "Spreader" },
  { key: "programs", label: "Pest / Mosquito / Termite" },
  { key: "tree_shrub", label: "Tree & Shrub" },
  { key: "inventory", label: "Active Inventory" },
  { key: "warnings", label: "Quarantine & Warnings" },
];

const stockTone = (status) => (status === "low" ? "warn" : status === "out" ? "alert" : "neutral");

function SheetHeader({ title, subtitle, asOfDate }) {
  return (
    <div className="truck-card-header">
      <div>
        <h2>{title}</h2>
        {subtitle && <div className="text-12 text-zinc-600">{subtitle}</div>}
      </div>
      <div className="text-11 text-zinc-500">Waves Pest Control · Live Truck Card · {asOfDate}</div>
    </div>
  );
}

function LawnCalendarSheet({ calendar, asOfDate }) {
  return (
    <section className="truck-card-sheet" data-testid="truck-card-lawn">
      <SheetHeader title="Lawn Program v13 — Monthly Calendar" subtitle="One whole-lawn tool per visit (hose or spreader), plus backpack spots. Follow the product label." asOfDate={asOfDate} />
      <div className="truck-card-months">
        {calendar.map((m) => (
          <div key={m.visit} className="truck-card-month" data-kind={m.kind}>
            <div className="flex items-baseline justify-between gap-2">
              <strong className="text-14 text-zinc-900">{m.month}</strong>
              <span className="text-11 uppercase text-zinc-500">{m.kind}</span>
            </div>
            <div className="mt-1 font-medium text-zinc-900">{m.primary}</div>
            {m.secondaryLines.length > 0 && (
              <div className="mt-1 text-11 text-zinc-600">Spots: {m.secondaryLines.slice(0, 3).map((l) => l.split(" — ")[0]).join(", ")}</div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function SpreaderSheet({ granulars, spreaderMeta, asOfDate }) {
  return (
    <section className="truck-card-sheet" data-testid="truck-card-spreader">
      <SheetHeader
        title={`Granular Spreader Settings (${spreaderMeta.spreader || "LESCO Rotary"})`}
        subtitle={spreaderMeta.firstUseRule}
        asOfDate={asOfDate}
      />
      <div className="overflow-x-auto">
        <table className="truck-card-table">
          <thead>
            <tr>
              <th>Product</th><th>Rate</th><th>Bag lb</th><th>LESCO Setting</th><th>Source / Calibration Note</th><th>Stock</th>
            </tr>
          </thead>
          <tbody>
            {granulars.map((g) => (
              <tr key={g.id}>
                <td>
                  <strong>{g.name}</strong>
                  {g.epa && <div className="text-11 text-zinc-500">EPA {g.epa}</div>}
                  {g.warning && <div className="text-11 text-amber-800">{g.warning}</div>}
                </td>
                <td>{g.rateText}</td>
                <td>{g.bagWeightLb ? `${g.bagWeightLb} lb` : "—"}</td>
                <td>
                  <strong>{g.settingSummary}</strong>
                  {g.calibrated && <span className="ml-1 text-11 text-emerald-700">(field tested)</span>}
                </td>
                <td className="text-11 text-zinc-600">{g.sourceNote}</td>
                <td><Badge tone={stockTone(g.stock.status)}>{g.stock.label}</Badge></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ProgramMixSheet({ programMixes, asOfDate }) {
  const rows = [...(programMixes.pest || []), ...(programMixes.mosquito || []), ...(programMixes.termite || [])];
  return (
    <section className="truck-card-sheet" data-testid="truck-card-programs">
      <SheetHeader title="Pest, Mosquito & Termite Mix Reference" subtitle="Zero mL for sprays — teaspoons / fl oz / oz / g only. Follow label caps and re-entry times." asOfDate={asOfDate} />
      <div className="overflow-x-auto">
        <table className="truck-card-table">
          <thead>
            <tr>
              <th>Program</th><th>Product</th><th>1 gal</th><th>4 gal FlowZone</th><th>100 gal</th><th>Use &amp; Limits</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.program}-${r.product}-${i}`}>
                <td className="font-medium">{r.program}</td>
                <td>
                  <strong>{r.product}</strong>
                  {r.generic && <div className="text-11 text-zinc-500">or {r.generic}</div>}
                  {r.epa && <div className="text-11 text-zinc-500">EPA {r.epa}</div>}
                </td>
                <td><strong>{r.perGal}</strong></td>
                <td>{r.gal4}</td>
                <td>{r.gal100}</td>
                <td className="text-11 text-zinc-600">{[r.where, r.sprayVolume, r.limit].filter(Boolean).join(" · ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function TreeShrubSheet({ treeShrub, asOfDate }) {
  return (
    <section className="truck-card-sheet" data-testid="truck-card-tree-shrub">
      <SheetHeader title="Tree & Shrub Field Guide & Palm Canopy Chart" subtitle="Rates from live Tree & Shrub field guide. Arborjet trunk injections keep mL per label." asOfDate={asOfDate} />
      <div className="mb-3 overflow-x-auto">
        <table className="truck-card-table">
          <thead>
            <tr>
              <th>Canopy width</th>
              {(treeShrub.palmChart || []).map((c) => <th key={c.widthFt}>{c.widthFt} ft</th>)}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>8-0-12 / 0-0-16 lb per palm</strong></td>
              {(treeShrub.palmChart || []).map((c) => <td key={c.widthFt}><strong>{c.lbPerPalm}</strong></td>)}
            </tr>
          </tbody>
        </table>
      </div>
      <div className="overflow-x-auto">
        <table className="truck-card-table">
          <thead>
            <tr>
              <th>Product</th><th>Kind</th><th>Rate</th><th>Targets &amp; Limits</th>
            </tr>
          </thead>
          <tbody>
            {(treeShrub.products || []).map((p) => (
              <tr key={p.name}>
                <td><strong>{p.name}</strong>{p.source && <div className="text-11 text-zinc-500">{p.source}</div>}</td>
                <td>{p.kind}</td>
                <td>
                  <strong>{p.summary}</strong>
                  {Array.isArray(p.mixRates) && p.mixRates.length > 0 && (
                    <div className="mt-0.5 text-11 text-zinc-800">
                      {p.mixRates.map((m, idx) => (
                        <div key={`mr-${idx}`}>
                          <strong>Waves operational:</strong> {m.dose}
                          {m.note && <span className="text-zinc-600"> · {m.note}</span>}
                          {m.limit && <span className="text-amber-800"> · {m.limit}</span>}
                        </div>
                      ))}
                    </div>
                  )}
                  {Array.isArray(p.rates) && p.rates.length > 0 && (
                    <div className="mt-0.5 text-11 text-zinc-600">
                      {p.rates.map(([rate, target], idx) => <div key={idx}><strong>{rate}:</strong> {target}</div>)}
                    </div>
                  )}
                </td>
                <td className="text-11 text-zinc-600">{[p.targets, p.apply, p.limits].filter(Boolean).join(" · ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const BASIS_LABELS = {
  per_1000: "per 1,000 sq ft",
  per_gallon: "per gal",
  pct_tank_volume: "% of tank volume",
  per_100_bed: "per 100 sq ft bed",
  per_dbh_in: "per in DBH",
  per_shrub_ft: "per ft height",
  direct: "direct",
};

function siteBasisText(site) {
  const basis = BASIS_LABELS[site.basis] || "";
  const carrier = Number(site.carrierGalPer1000);
  if (site.basis === "per_1000" && carrier > 0) {
    const cov100 = Math.round(100000 / carrier).toLocaleString("en-US");
    return `${basis} · ${carrier} gal/1k (100 gal covers ${cov100} sq ft)`;
  }
  return basis;
}

function InventoryMixSheet({ rows, mixRules, asOfDate }) {
  return (
    <section className="truck-card-sheet" data-testid="truck-card-inventory">
      <SheetHeader title="Active Inventory Spray & Tank-Mix Reference" subtitle="Live from products_catalog and product_mix_rules. Always verify multi-site products by target site." asOfDate={asOfDate} />
      <div className="overflow-x-auto">
        <table className="truck-card-table">
          <thead>
            <tr>
              <th>Product</th><th>Use Site(s)</th><th>1 gal</th><th>4 gal</th><th>100 gal</th><th>Mix Order</th><th>Stock</th>
            </tr>
          </thead>
          <tbody>
            {rows.flatMap((r) => {
              const entries = r.sites.length > 0
                ? r.sites.map((s, idx) => ({
                  key: `${r.id}-s-${idx}`,
                  siteLabel: s.siteLabel,
                  rateLabel: [s.rateLabel, siteBasisText(s)].filter(Boolean).join(" · "),
                  note: s.note,
                  tank: s.tank || r.tank,
                }))
                : [{ key: `${r.id}-default`, siteLabel: r.primarySiteLabel, rateLabel: null, note: null, tank: r.tank }];
              return entries.map((e) => (
                <tr key={e.key}>
                  <td>
                    <strong>{r.name}</strong>
                    {r.epa && <div className="text-11 text-zinc-500">EPA {r.epa}</div>}
                    {r.warning && <div className="text-11 text-amber-800">{r.warning}</div>}
                  </td>
                  <td className="text-11">
                    <strong>{e.siteLabel}</strong>
                    {e.rateLabel && <div>{e.rateLabel}</div>}
                    {e.note && <div className="text-zinc-500">{e.note}</div>}
                  </td>
                  <td><strong>{e.tank?.gal1 || "—"}</strong></td>
                  <td>{e.tank?.gal4 || "—"}</td>
                  <td>{e.tank?.gal100 || "—"}</td>
                  <td className="text-11 text-zinc-600">{r.mixingOrder ? r.mixingOrder.replace(/_/g, " ") : "—"}</td>
                  <td><Badge tone={stockTone(r.stock.status)}>{r.stock.label}</Badge></td>
                </tr>
              ));
            })}
          </tbody>
        </table>
      </div>
      {mixRules.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 text-12 font-semibold uppercase tracking-label text-zinc-700">Tank-Mix Safety Rules (Never / Caution)</h3>
          <div className="grid gap-1 text-12">
            {mixRules.map((rule) => (
              <div key={rule.id} className="rounded-sm border border-zinc-200 px-2 py-1">
                <Badge tone={rule.verdict === "never" ? "alert" : "warn"}>{rule.verdict.toUpperCase()}</Badge>{" "}
                {rule.jarTestRequired && <><Badge tone="warn">JAR TEST FIRST</Badge>{" "}</>}
                <strong>{rule.productA}</strong> + <strong>{rule.productB}</strong> — {rule.reason}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function WarningsSheet({ warnings, asOfDate }) {
  return (
    <section className="truck-card-sheet" data-testid="truck-card-warnings">
      <SheetHeader title="Quarantined, Office-Only & Burn-Risk Warnings" subtitle="Never load quarantined or office-only non-residential products onto residential route trucks." asOfDate={asOfDate} />
      <div className="grid gap-3">
        <div>
          <h3 className="mb-1 text-12 font-semibold uppercase text-red-700">Permanent Quarantines &amp; Office-Only (Hidden from Techs)</h3>
          <ul className="m-0 list-disc pl-5 text-12 text-zinc-800">
            {(warnings.permanentQuarantines || []).map((q) => (
              <li key={q.name}><strong>{q.name}</strong> (EPA {q.epa}): {q.reason}</li>
            ))}
            {(warnings.officeOnly || []).map((q) => (
              <li key={q.id}><strong>{q.name}</strong>{q.epa ? ` (EPA ${q.epa})` : ""}: {q.reason}</li>
            ))}
          </ul>
        </div>
        {(warnings.siteAndBurnWarnings || []).length > 0 && (
          <div>
            <h3 className="mb-1 text-12 font-semibold uppercase text-amber-800">Burn-Risk &amp; Site-Restriction Warnings ({warnings.siteAndBurnWarnings.length})</h3>
            <div className="overflow-x-auto">
              <table className="truck-card-table">
                <thead>
                  <tr><th>Product</th><th>Stock</th><th>Warning</th></tr>
                </thead>
                <tbody>
                  {warnings.siteAndBurnWarnings.map((w) => (
                    <tr key={w.id}>
                      <td><strong>{w.name}</strong>{w.epa && <div className="text-11 text-zinc-500">EPA {w.epa}</div>}</td>
                      <td><Badge tone={stockTone(w.stock.status)}>{w.stock.label}</Badge></td>
                      <td className="text-11 text-zinc-700">{w.warning}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function TruckCardsToolbar({ counts, inStockOnly, setInStockOnly, sheet, setSheet, onRefresh }) {
  return (
    <>
      <Card className="truck-cards-no-print">
        <CardBody className="flex flex-wrap items-center justify-between gap-3">
          <div className="grid gap-1">
            <div className="text-14 font-semibold text-zinc-900">Live Printable Truck Cards</div>
            <div className="text-12 text-zinc-600">
              Generated live from {counts?.activeCatalog || 0} active products ({counts?.inStock || 0} in stock), calibrated LESCO spreader settings, and v13 protocols. Prints landscape letter.
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex cursor-pointer items-center gap-2 text-12 text-zinc-700">
              <Checkbox checked={inStockOnly} onChange={(e) => setInStockOnly(e.target.checked)} />
              <span>In stock only</span>
            </label>
            <Button variant="secondary" onClick={onRefresh}><RefreshCw className="h-3.5 w-3.5" />Refresh</Button>
            <Button onClick={() => window.print()}><Printer className="h-3.5 w-3.5" />Print / Save PDF</Button>
          </div>
        </CardBody>
      </Card>
      <div className="truck-cards-no-print flex flex-wrap gap-1.5" role="tablist" aria-label="Truck card sheets">
        {SHEETS.map((s) => (
          <button
            key={s.key}
            type="button"
            role="tab"
            aria-selected={sheet === s.key}
            onClick={() => setSheet(s.key)}
            className={`rounded-sm border px-3 py-1.5 text-12 font-medium ${sheet === s.key ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50"}`}
          >
            {s.label}
          </button>
        ))}
      </div>
    </>
  );
}

function TruckCardSheets({ data, sheet, granulars, inventory }) {
  const show = (key) => sheet === "all" || sheet === key;
  return (
    <>
      {show("lawn") && <LawnCalendarSheet calendar={data.lawnCalendar || []} asOfDate={data.asOfDate} />}
      {show("spreader") && <SpreaderSheet granulars={granulars} spreaderMeta={data.spreaderMeta || {}} asOfDate={data.asOfDate} />}
      {show("programs") && <ProgramMixSheet programMixes={data.programMixes || {}} asOfDate={data.asOfDate} />}
      {show("tree_shrub") && <TreeShrubSheet treeShrub={data.treeShrub || {}} asOfDate={data.asOfDate} />}
      {show("inventory") && <InventoryMixSheet rows={inventory} mixRules={data.mixSafetyRules || []} asOfDate={data.asOfDate} />}
      {show("warnings") && <WarningsSheet warnings={data.warnings || {}} asOfDate={data.asOfDate} />}
    </>
  );
}

const filterInStock = (rows, inStockOnly) => (inStockOnly ? rows.filter((r) => r.stock.status === "ok" || r.stock.status === "low") : rows);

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
      .catch((err) => setError(err.message || "Could not load truck cards"))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  const filteredGranulars = useMemo(() => filterInStock(data?.granulars || [], inStockOnly), [data, inStockOnly]);
  const filteredInventory = useMemo(() => filterInStock(data?.inventoryMixes || [], inStockOnly), [data, inStockOnly]);

  if (loading) return <Card><CardBody className="text-13 text-zinc-500">Building live truck cards from catalog and protocols...</CardBody></Card>;
  if (error) {
    return (
      <Card>
        <CardBody className="flex flex-wrap items-center justify-between gap-3 text-13 text-red-700">
          <span className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" />{error}</span>
          <Button variant="secondary" onClick={load}><RefreshCw className="h-3.5 w-3.5" />Retry</Button>
        </CardBody>
      </Card>
    );
  }
  if (!data) return null;

  const sheetsNode = <TruckCardSheets data={data} sheet={sheet} granulars={filteredGranulars} inventory={filteredInventory} />;
  return (
    <>
      <div className="grid min-w-0 gap-4">
        <TruckCardsToolbar counts={data.counts} inStockOnly={inStockOnly} setInStockOnly={setInStockOnly} sheet={sheet} setSheet={setSheet} onRefresh={load} />
        <div className="min-w-0">{sheetsNode}</div>
      </div>
      {createPortal(<div className="truck-cards-print-sheet">{sheetsNode}</div>, document.body)}
    </>
  );
}
