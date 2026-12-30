// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  Field,
  Input,
  Select,
} from "../../components/ui";
import PricingRow from "../../components/admin/PricingRow";
import { requestReason } from "../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

const af = (p, o = {}) =>
  fetch(`${API_BASE}${p}`, {
    ...o,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...o.headers,
    },
  }).then(async (r) => {
    // A 401/429/500 JSON body is not data — throw so the callers' catch
    // blocks render their error state instead of a blank table.
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(requestReason(body.error, r.status, o.method));
    return body;
  });

export const MARGIN_SAMPLE = { lotSqFt: 10000, homeSqFt: 2000, lawnSqFt: 5000, bedArea: 1500, tier: "gold" };

const SIZES = [["lotSqFt", "Lot sq ft"], ["homeSqFt", "Home sq ft"], ["lawnSqFt", "Lawn sq ft"], ["bedArea", "Bed sq ft"]];

const dollars = (value) => value == null ? null : `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: value % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const NAMES = { pest_control: "Pest", lawn_care: "Lawn", tree_shrub: "Trees & shrubs" };
const serviceName = (key) => NAMES[key] || key.replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase());
const fromInventory = (source) => ["inventory_cost_per_unit", "inventory_best_price_unit_size"].includes(source);

// The margin is the figure; a word joins it only when it needs a look: red under 35%, amber under 45%.
function MarginRow({ service }) {
  const [open, setOpen] = useState(false);
  const { margin } = service;
  const warning = margin == null || margin >= 0.45 ? null : margin < 0.35 ? ["alert", "Too low"] : ["warn", "Low"];
  const details = [
    ["Price before discount", dollars(service.annual)], ["Price after discount", dollars(service.afterDiscount)], ["Our cost", dollars(service.estimatedCost)],
    ["Material per visit", service.materialPerVisit == null ? null : `$${Number(service.materialPerVisit).toFixed(2)}`],
    ["Material cost from", fromInventory(service.materialCostSource) ? "Inventory" : "An estimate"],
  ].filter(([, value]) => value);
  const facts = [
    service.afterDiscount != null && `${dollars(service.afterDiscount)} a year`,
    service.estimatedCost != null && `${dollars(service.estimatedCost)} cost${fromInventory(service.materialCostSource) ? "" : ", estimated"}`,
  ].filter(Boolean).join(" · ");
  return <PricingRow name={serviceName(service.service)} facts={facts} open={open} onToggle={() => setOpen(!open)}
    figure={margin != null && <span className="flex shrink-0 flex-col items-end"><span className="u-nums text-16 font-semibold text-ink-primary">{(margin * 100).toFixed(1)}%</span>{warning && <Badge tone={warning[0]}>{warning[1]}</Badge>}</span>}>
    <dl className="m-0">{details.map(([label, value]) => <div key={label} className="flex min-h-11 items-center justify-between gap-3 border-t border-zinc-200 px-4"><dt>{label}</dt><dd className="u-nums m-0">{value}</dd></div>)}</dl>
  </PricingRow>;
}

export function MarginCalculator({ sample, onSampleChange, lastPriceRequest }) {
  const { lotSqFt, homeSqFt, lawnSqFt, bedArea, tier } = sample;
  const change = (field, value) => onSampleChange({ ...sample, [field]: value });
  const [margins, setMargins] = useState(null);
  const [loading, setLoading] = useState(false);

  const fetchMargins = async () => {
    setLoading(true);
    try {
      await lastPriceRequest.current; // a price can still be on its way
      const data = await af("/admin/pricing-config/margin-check", {
        method: "POST",
        body: JSON.stringify({
          lotSqFt,
          homeSqFt,
          lawnSqFt,
          bedArea,
          waveguardTier: tier,
        }),
      });
      setMargins(data);
    } catch (error) {
      // af() throws the server's message on a non-2xx; discarding it made an
      // expired session or a 500 look like "no results" with no explanation.
      setMargins({ error: error.message || "Margin check failed" });
    }
    setLoading(false);
  };
  useEffect(() => { fetchMargins(); }, []);

  return (
    <div className="space-y-5">
    <Card>
      <CardBody className="space-y-4">
        {/* Locked while it calculates, so the numbers below always belong to these boxes. */}
        <fieldset data-swipe-free disabled={loading} className="contents"><div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {SIZES.map(([field, label]) => <Field key={field} label={label}><Input type="number" inputMode="numeric" value={sample[field]} onChange={(event) => change(field, Number(event.target.value))} className="u-nums" /></Field>)}
          <Field label="WaveGuard"><Select value={tier} onChange={(event) => change("tier", event.target.value)}><option value="bronze">Bronze</option><option value="silver">Silver</option><option value="gold">Gold</option><option value="platinum">Platinum</option></Select></Field>
        </div></fieldset>
        <Button className="w-full sm:w-auto" onClick={fetchMargins} loading={loading}>{loading ? "Calculating..." : "Calculate"}</Button>
        {margins?.waveguardTierMismatch && <div role="status" className="waves-tint-warn rounded-md border px-3 py-2 text-14">{`Engine priced this bundle as ${margins.waveguardTier.toUpperCase()} (requested ${String(margins.waveguardTierRequested || tier).toUpperCase()}) — tier thresholds are out of line with the engine; margins below are ${margins.waveguardTier.toUpperCase()} margins.`}</div>}
        {margins?.error && <ActionFeedback error>{margins.error}</ActionFeedback>}
      </CardBody>
    </Card>
    {margins?.services && <Card aria-label="Service margins" role="group" className="divide-y divide-hairline divide-zinc-200 overflow-hidden">{margins.services.map((service) => <MarginRow key={service.service} service={service} />)}</Card>}
    </div>
  );
}
