// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Select,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../components/ui";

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
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    return body;
  });

export const MARGIN_SAMPLE = { lotSqFt: 10000, homeSqFt: 2000, lawnSqFt: 5000, bedArea: 1500, tier: "gold" };

const SIZES = [["lotSqFt", "Lot sq ft"], ["homeSqFt", "Home sq ft"], ["lawnSqFt", "Lawn sq ft"], ["bedArea", "Bed sq ft"]];

export function MarginCalculator({ sample, onSampleChange, lastPriceRequest }) {
  const { tier } = sample;
  // Held as typed, so a box can be cleared and retyped; sent as numbers.
  const [lotSqFt, homeSqFt, lawnSqFt, bedArea] = SIZES.map(([field]) => Number(sample[field]));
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

  const costSourceLabel = (source) => source === "inventory_cost_per_unit" || source === "inventory_best_price_unit_size" ? "Inventory" : "Fallback";
  // A fallback cost is an estimate, not a measured one — main flagged it amber.
  const costSourceTone = (source) => costSourceLabel(source) === "Fallback" ? "warn" : "neutral";
  // Three bands, three tones, as on main: healthy green, the 0.35-0.45
  // "Acceptable" band amber so a drifting margin is still visible, below-floor
  // red. Collapsing the middle band to neutral removed the only warning.
  const marginTone = (margin) => margin < 0.35 ? "alert" : margin >= 0.45 ? "strong" : "warn";
  const marginLabel = (margin) => margin >= 0.45 ? "Healthy" : margin >= 0.35 ? "Acceptable" : "Below floor";

  return (
    <Card>
      <CardHeader><CardTitle className="text-16">Margin calculator</CardTitle></CardHeader>
      <CardBody className="space-y-4">
        {/* Locked while it calculates, so the numbers below always belong to these boxes. */}
        <fieldset disabled={loading} className="contents"><div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {SIZES.map(([field, label]) => <Field key={field} label={label}><Input type="number" inputMode="numeric" value={sample[field]} onChange={(event) => change(field, event.target.value)} className="u-nums" /></Field>)}
          <Field label="WaveGuard"><Select value={tier} onChange={(event) => change("tier", event.target.value)}><option value="bronze">Bronze</option><option value="silver">Silver</option><option value="gold">Gold</option><option value="platinum">Platinum</option></Select></Field>
        </div></fieldset>
        <Button className="w-full sm:w-auto" onClick={fetchMargins} loading={loading}>{loading ? "Calculating..." : "Calculate"}</Button>
        {margins?.waveguardTierMismatch && <div role="status" className="waves-tint-warn rounded-md border px-3 py-2 text-14">{`Engine priced this bundle as ${margins.waveguardTier.toUpperCase()} (requested ${String(margins.waveguardTierRequested || tier).toUpperCase()}) — tier thresholds are out of line with the engine; margins below are ${margins.waveguardTier.toUpperCase()} margins.`}</div>}
        {margins?.waveguardTier && !margins.waveguardTierMismatch && <ActionFeedback>{`Margins priced at ${margins.waveguardTier.toUpperCase()} tier discounts.`}</ActionFeedback>}
        {margins?.services && <Table layout="records" aria-label="Service margins"><THead><TR><TH>Service</TH><TH align="right">Annual price</TH><TH align="right">Est. cost</TH><TH>Cost source</TH><TH align="right">After discount</TH><TH align="right">Margin</TH><TH>Status</TH></TR></THead><TBody>{margins.services.map((service) => <TR key={service.service}><TD className="font-medium capitalize">{service.service.replace(/_/g, " ")}</TD><TD data-label="Annual price" align="right" nums>${service.annual?.toLocaleString() || "—"}</TD><TD data-label="Est. cost" align="right" nums className="text-ink-secondary">${service.estimatedCost?.toLocaleString() || "—"}</TD><TD data-label="Cost source"><div><Badge tone={costSourceTone(service.materialCostSource)}>{costSourceLabel(service.materialCostSource)}</Badge>{service.materialPerVisit != null ? <span className="ml-2 text-ui-caption text-ink-secondary u-nums">${Number(service.materialPerVisit).toFixed(2)}/visit</span> : ""}</div></TD><TD data-label="After discount" align="right" nums>${service.afterDiscount?.toLocaleString() || "—"}</TD><TD data-label="Margin" align="right" nums className="font-medium">{service.margin != null ? `${(service.margin * 100).toFixed(1)}%` : "—"}</TD><TD data-label="Status"><div>{service.margin != null && <Badge tone={marginTone(service.margin)}>{marginLabel(service.margin)}</Badge>}</div></TD></TR>)}</TBody></Table>}
        {margins?.error && <ActionFeedback error>{margins.error}</ActionFeedback>}
      </CardBody>
    </Card>
  );
}
