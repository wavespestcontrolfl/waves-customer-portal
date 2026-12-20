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
      <CardHeader className="flex flex-wrap items-start justify-between gap-3"><CardTitle className="text-16">Margin calculator</CardTitle><Button onClick={fetchMargins} loading={loading}>{loading ? "Calculating..." : "Calculate"}</Button></CardHeader>
      <CardBody className="space-y-4">
        {/* Locked while it calculates, so the numbers below always belong to these boxes. */}
        <fieldset disabled={loading} className="contents"><div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Field label="Lot SqFt"><Input type="number" value={lotSqFt} onChange={(event) => change("lotSqFt", Number(event.target.value))} className="u-nums" /></Field>
          <Field label="Home SqFt"><Input type="number" value={homeSqFt} onChange={(event) => change("homeSqFt", Number(event.target.value))} className="u-nums" /></Field>
          <Field label="Lawn SqFt"><Input type="number" value={lawnSqFt} onChange={(event) => change("lawnSqFt", Number(event.target.value))} className="u-nums" /></Field>
          <Field label="Bed area"><Input type="number" value={bedArea} onChange={(event) => change("bedArea", Number(event.target.value))} className="u-nums" /></Field>
          <Field label="WaveGuard"><Select value={tier} onChange={(event) => change("tier", event.target.value)}><option value="bronze">Bronze</option><option value="silver">Silver</option><option value="gold">Gold</option><option value="platinum">Platinum</option></Select></Field>
        </div></fieldset>
        {/* Main painted the mismatch branch amber and the normal status muted;
            one neutral ActionFeedback for both made a tier drift look routine. */}
        {margins?.waveguardTier && <ActionFeedback className={margins.waveguardTierMismatch ? "!text-warn-fg" : undefined}>{margins.waveguardTierMismatch
          ? `Engine priced this bundle as ${margins.waveguardTier.toUpperCase()} (requested ${String(margins.waveguardTierRequested || tier).toUpperCase()}) — tier thresholds are out of line with the engine; margins below are ${margins.waveguardTier.toUpperCase()} margins.`
          : `Margins priced at ${margins.waveguardTier.toUpperCase()} tier discounts.`}</ActionFeedback>}
        {margins?.services && <Table className="min-w-[840px]" aria-label="Service margins"><THead><TR><TH>Service</TH><TH align="right">Annual price</TH><TH align="right">Est. cost</TH><TH>Cost source</TH><TH align="right">After discount</TH><TH align="right">Margin</TH><TH>Status</TH></TR></THead><TBody>{margins.services.map((service) => <TR key={service.service}><TD className="font-medium capitalize">{service.service.replace(/_/g, " ")}</TD><TD align="right" nums>${service.annual?.toLocaleString() || "—"}</TD><TD align="right" nums className="text-ink-secondary">${service.estimatedCost?.toLocaleString() || "—"}</TD><TD><Badge tone={costSourceTone(service.materialCostSource)}>{costSourceLabel(service.materialCostSource)}</Badge>{service.materialPerVisit != null ? <span className="ml-2 text-ui-caption text-ink-secondary u-nums">${Number(service.materialPerVisit).toFixed(2)}/visit</span> : ""}</TD><TD align="right" nums>${service.afterDiscount?.toLocaleString() || "—"}</TD><TD align="right" nums className="font-medium">{service.margin != null ? `${(service.margin * 100).toFixed(1)}%` : "—"}</TD><TD>{service.margin != null && <Badge tone={marginTone(service.margin)}>{marginLabel(service.margin)}</Badge>}</TD></TR>)}</TBody></Table>}
        {margins?.error && <ActionFeedback error>{margins.error}</ActionFeedback>}
      </CardBody>
    </Card>
  );
}
