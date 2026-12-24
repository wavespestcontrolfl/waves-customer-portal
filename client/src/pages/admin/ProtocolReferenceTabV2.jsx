// admin-ui-standard: v1
import { MakerName } from "../../components/admin/BrandLogo";
import { BesideProductPhoto } from "../../components/ProductPhoto";
import React, { useEffect, useRef, useState } from "react";
import { Button, Badge, Card, Input, ScanStrip, Select } from "../../components/ui";
import { cn } from "../../components/ui/cn";
import ProtocolTankSheet, { directionLines, itemMixWarnings, mixOrderWarnings, sheetTanks } from "./ProtocolTankSheet";
import ProtocolMixTable from "../../components/admin/ProtocolMixTable";
import { formatGenericTag, genericForProduct } from "../../lib/approved-product-generics";
import TreeShrubFieldGuide from "../../components/admin/TreeShrubFieldGuide";
import { EPA_REG_PATTERN, productLabelLink } from "../../lib/product-label";
import { tankCoverageLines, tankFillLines } from "./protocolTankOptions";
import {
  MONTH_NAMES,
  PRODUCT_DESCRIPTIONS,
  PRODUCT_DESCRIPTIONS_V13,
  TRACK_SAFETY_RULES,
  stripLegacyBoilerplate,
} from "./SchedulePage";

const FALLBACK_LAWN_TRACKS = [
  { key: "st_augustine", name: "St. Augustine Lawn Care Protocol", visits: 12 },
];
const FALLBACK_SERVICE_PROGRAMS = [
  { key: "tree_shrub", name: "Tree & Shrub Protocol", visits: 12 },
  {
    key: "pest",
    name: "Pest Control Protocol",
    visits: 3,
  },
  { key: "rodent", name: "Rodent Control Protocol", visits: 7 },
  { key: "mosquito", name: "Mosquito Control Protocol", visits: 5 },
  { key: "palm_injection", name: "Palm Injection Protocol", visits: 4 },
  { key: "cockroach", name: "Cockroach Control Protocol", visits: 5 },
  { key: "flea", name: "Flea Control Protocol", visits: 2 },
  { key: "bed_bug", name: "Bed Bug Control Protocol", visits: 3 },
  { key: "bee_wasp", name: "Bee & Wasp Control Protocol", visits: 2 },
  { key: "termite", name: "Termite Control Protocol", visits: 7 },
  { key: "mosquito_misting", name: "Mosquito Misting System Protocol", visits: 3 },
];

// The picker shows "Bed Bug", not "Bed Bug Control Protocol".
function programDisplayName(name) {
  return String(name).replace(/ (Control |System )?Protocol$/, "");
}

function visitDisplayTitle(visit, idx = 0) {
  const raw = visit?.visit_type
    || String(visit?.primary || "").split("\n")[0]
    || `Visit ${visit?.visit ?? idx + 1}`;
  const clean = raw
    .replace(/\s*\([^)]*\)\s*$/g, "")
    .replace(/\s*Protocol$/i, "")
    .trim();
  return clean.length > 28 ? `${clean.slice(0, 27).trimEnd()}…` : clean;
}

function visitTabMeta(visit, idx = 0) {
  const rawMonth = String(visit?.month || "").trim();
  const hasMonth = Boolean(rawMonth) && rawMonth.toLowerCase() !== "any";
  const num = visit?.visit ?? idx + 1;
  const title = visitDisplayTitle(visit, idx);
  return {
    headingMonth: hasMonth ? rawMonth : title,
    item: {
      key: idx,
      label: hasMonth ? rawMonth : `Visit ${num}`,
      value: hasMonth ? `V${num}` : title,
      ariaLabel: hasMonth ? `Visit ${num}, ${rawMonth}` : `Visit ${num}, ${title}`,
    },
  };
}

function ProtocolTierLegend({ isLawnTrack, visits }) {
  const hasTier9x = visits?.some((v) => v.tier_9x !== undefined);
  const hasSpotReserve = visits?.some((v) => parseFloat(v.conditional_cost) > 0);
  if (!isLawnTrack && !hasTier9x && !hasSpotReserve) return null;
  return (
    <div className="flex gap-3 flex-wrap items-center px-3.5 py-2 bg-white border border-hairline border-zinc-200 rounded-md">
      {" "}
      <span className="text-11 font-medium u-label text-ink-tertiary">
        Tier Legend
      </span>{" "}
      <span className="text-12 text-ink-secondary inline-flex items-center gap-1">
        {" "}
        <span className="inline-block w-2 h-2 rounded-full bg-zinc-900" />
        included
      </span>{" "}
      <span className="text-12 text-ink-tertiary inline-flex items-center gap-1">
        {" "}
        <span className="inline-block w-2 h-2 rounded-full border-hairline border-zinc-400 box-border" />
        not included
      </span>{" "}
      {hasTier9x && (
        <span className="text-11 text-ink-tertiary u-label">
          6x / 9x visits per year
        </span>
      )}{" "}
      {hasSpotReserve && (
        <span className="text-11 text-ink-tertiary u-label">
          Spot reserve = ¼ gated fungicide/insecticide · ⅛ herbicide spot
        </span>
      )}{" "}
    </div>
  );
}

function adminFetch(path, options = {}) {
  const token = localStorage.getItem("waves_admin_token");
  return fetch(`/api${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  }).then(async (r) => {
    if (!r.ok)
      throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    return r.json();
  });
}

const CONDITIONAL_LINE_RE =
  /^if\s|\bif\b|\bonly\b|\bwhere\b|\binstead\b|\brescue\b|\bcurative\b|\bthreshold\b|\bspot treat|\bpremium\b|\bfor (whitefly|scale|aphid|caterpillar|mite|borer|confirmed)/i;

// The v13 lawn payload carries its own safety_rules (GATE_LAWN_V13); with the gate off the
// payload has none and the legacy descriptions (Celsius max 3x/year) apply.
function productDescriptionsFor(trackData) {
  return trackData?.safety_rules ? { ...PRODUCT_DESCRIPTIONS, ...PRODUCT_DESCRIPTIONS_V13 } : PRODUCT_DESCRIPTIONS;
}

function parseProductLines(text, descriptions = PRODUCT_DESCRIPTIONS) {
  if (!text) return [];
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((line) => {
      const warning = /^\u26a0/.test(line.trim());
      let clean = line.replace(/^[\u2605\u26a0]\s*/, "").trim();
      // Cost annotations anywhere in the line, ALL occurrences summed:
      // "($4.68)", "($6.56 est)", combined "($1.91+$21.79)", and multiple
      // separate annotations ("Hydretain ($10.59) + Chelated AM ($1.40)").
      // Surrounding text is preserved ("Headway ONLY if severe ($26.13) —
      // resets FRAC 11 clock").
      let cost = null;
      let estimated = false;
      let costTotal = 0;
      let costFound = false;
      clean = clean
        .replace(
          /\(\$([\d.]+(?:\s*\+\s*\$?[\d.]+)*)(\s+est)?\)/g,
          (_full, amounts, estFlag) => {
            costFound = true;
            costTotal += amounts
              .split("+")
              .reduce(
                (sum, part) =>
                  sum + (parseFloat(part.replace(/[^\d.]/g, "")) || 0),
                0,
              );
            if (estFlag) estimated = true;
            return "";
          },
        )
        .replace(/\s{2,}/g, " ")
        .trim();
      if (costFound) cost = costTotal;
      const conditional = CONDITIONAL_LINE_RE.test(clean);
      // "Product name: rate and detail" \u2192 split name from detail
      let name = clean;
      let detail = null;
      const colonIdx = clean.indexOf(": ");
      if (colonIdx > 0 && colonIdx <= 48) {
        name = clean.slice(0, colonIdx).trim();
        detail = clean.slice(colonIdx + 2).trim();
      }
      const lookupName = name.toLowerCase();
      const lookupLine = clean.toLowerCase();
      let description = null;
      for (const [key, val] of Object.entries(descriptions)) {
        // Word-boundary match — bare `includes` matched "pillar" inside
        // "caterpillar" and hung fungicide copy on an insecticide line.
        const keyRe = new RegExp(
          `(^|[^a-z0-9])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`,
        );
        if (keyRe.test(lookupName) || keyRe.test(lookupLine)) {
          description = val;
          break;
        }
      }
      return {
        raw: line,
        name,
        detail,
        cost,
        estimated,
        conditional,
        warning,
        description,
      };
    });
}

function TierDotV2({ active, label }) {
  return (
    <span className="inline-flex items-center gap-1 mr-2">
      {" "}
      <span
        className={cn(
          "inline-block w-2 h-2 rounded-full border-hairline",
          active
            ? "bg-zinc-900 border-zinc-900"
            : "bg-transparent border-zinc-400",
        )}
      />{" "}
      <span
        className={cn(
          "text-11 font-medium u-label",
          active ? "text-zinc-900" : "text-ink-tertiary",
        )}
      >
        {label}
      </span>{" "}
    </span>
  );
}

function TierDotsV2({ tiers, tier4x, tier6x, tier9x }) {
  // Old Bronze/Silver/Enhanced/Premium dots are retired; keep only numeric frequency badges (6x / 9x).
  if (tiers) return null;
  if (tier4x === undefined && tier6x === undefined && tier9x === undefined) return null;
  // Tree & Shrub sells 6 and 9 visits a year; the 4x tier was retired
  // 2026-09-24, so a program that carries tier_9x shows 6x and 9x.
  if (tier9x !== undefined) {
    return (
      <div className="flex items-center gap-1">
        {" "}
        <TierDotV2 active={tier6x} label="6x" />{" "}
        <TierDotV2 active={tier9x} label="9x" />{" "}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1">
      {" "}
      <TierDotV2 active={tier4x} label="4x" />{" "}
      <TierDotV2 active={tier6x} label="6x" />{" "}
    </div>
  );
}

const PROTOCOL_COST_LABELS = {
  inventory: "Per job",
  standard: "Standard",
  elevated: "Elevated",
  inspection: "Inspection",
  materials: "Materials",
  scope: "By scope",
  follow_up: "Follow-up",
  station_count: "By station count",
  linear_footage: "By linear footage",
  square_footage: "By square footage",
  room_count: "By room count",
  per_palm: "Per palm",
  event: "Event",
  install: "Install",
  refill: "Refill",
};

function formatProtocolCost(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  if (Number.isFinite(n)) return `$${n.toFixed(2)}`;
  const key = String(value).trim();
  if (PROTOCOL_COST_LABELS[key]) return PROTOCOL_COST_LABELS[key];
  return key.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function ProductLineRow({ line, muted }) {
  return (
    <div className="flex items-baseline gap-3 py-1 border-b border-hairline border-zinc-100 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div
          className={cn(
            "text-13 leading-normal",
            muted ? "text-ink-secondary" : "text-ink-primary",
            line.warning && "text-alert-fg",
          )}
        >
          {line.conditional && (
            <span className="mr-1.5 inline-block align-middle rounded-xs border-hairline border-zinc-300 px-1 text-11 font-medium u-label text-ink-tertiary">
              IF
            </span>
          )}
          <span className="font-medium">{line.name}</span>
          {genericForProduct(line.name) && (
            <span className="font-normal text-ink-secondary">{formatGenericTag(genericForProduct(line.name))}</span>
          )}
        </div>
        {line.detail && (
          <div className="text-12 text-ink-tertiary leading-normal">
            {line.detail}
          </div>
        )}
        {line.description && (
          <div className="text-11 text-ink-tertiary italic leading-normal">
            {line.description}
          </div>
        )}
      </div>
      <div className="flex-shrink-0 text-12 font-mono u-nums text-ink-primary whitespace-nowrap">
        {line.cost != null ? `$${line.cost.toFixed(2)}` : "—"}
        {line.estimated && (
          <span className="ml-0.5 text-11 text-ink-tertiary">est</span>
        )}
      </div>
    </div>
  );
}

function visitSopText(visit) {
  return [
    visit.visit_type ? `Visit type: ${visit.visit_type}` : null,
    visit.main_goal ? `Goal: ${visit.main_goal}` : null,
    stripLegacyBoilerplate(visit.notes),
  ]
    .filter(Boolean)
    .join("\n");
}

function CalendarLine({ line, muted }) {
  return (
    <div className="mb-1 last:mb-0 flex items-baseline gap-2">
      <div className="min-w-0 flex-1 leading-normal">
        {line.conditional && (
          <span className="mr-1 inline-block align-middle rounded-xs border-hairline border-zinc-300 px-0.5 text-11 font-medium u-label text-ink-tertiary">
            IF
          </span>
        )}
        <span
          className={cn(
            "font-medium",
            muted ? "text-ink-secondary" : "text-ink-primary",
            line.warning && "text-alert-fg",
          )}
        >
          {line.name}
        </span>
        {line.detail && (
          <span className="text-ink-tertiary"> — {line.detail}</span>
        )}
        {line.description && (
          <div className="text-12 text-ink-tertiary italic">
            {line.description}
          </div>
        )}
      </div>
      {line.cost != null && (
        <span className="flex-shrink-0 font-mono u-nums text-11 text-ink-primary whitespace-nowrap">
          ${line.cost.toFixed(2)}
          {line.estimated && (
            <span className="ml-0.5 text-11 text-ink-tertiary">est</span>
          )}
        </span>
      )}
    </div>
  );
}

function CurrentVisitCardV2({ visit, isLawnTrack, pricingRestricted, descriptions }) {
  if (!visit) return null;
  const primaryProducts = parseProductLines(visit.primary, descriptions);
  const secondaryProducts = parseProductLines(visit.secondary, descriptions);
  const materialCost = parseFloat(visit.material_cost);
  // Lawn material_cost is the 10,000 sqft basis while conditional_cost
  // reserves derive from ~4,500 sqft inline line costs — normalize before
  // summing. Service programs (tree_shrub/pest/termite) are per-property
  // on both fields; no scaling. (This card only renders behind the
  // isServiceProgram gate today, but stays correct if that ever changes.)
  const rawConditional = parseFloat(visit.conditional_cost);
  const conditionalCost = Number.isFinite(rawConditional)
    ? rawConditional * (isLawnTrack ? 10000 / 4500 : 1)
    : rawConditional;
  const laborCost = parseFloat(visit.labor_cost);
  const expectedTotal =
    (Number.isFinite(materialCost) ? materialCost : 0) +
    (Number.isFinite(conditionalCost) ? conditionalCost : 0) +
    (Number.isFinite(laborCost) ? laborCost : 0);
  const hasNumericCost =
    Number.isFinite(materialCost) ||
    Number.isFinite(conditionalCost) ||
    Number.isFinite(laborCost);

  const warnings = [];
  if (visit.notes) {
    const parts = visit.notes.split(/\.\s+|\n/).filter(Boolean);
    parts.forEach((p) => {
      const lower = p.toLowerCase();
      if (
        lower.includes("weather") ||
        lower.includes(">90") ||
        lower.includes("<85") ||
        (lower.includes("celsius") && lower.includes("app")) ||
        lower.includes("threshold") ||
        lower.includes("blackout")
      ) {
        warnings.push(p.trim().replace(/^\u2605\s*/, ""));
      }
    });
  }

  return (
    <Card className="overflow-hidden mb-2">
      {" "}
      <div className="px-4 py-3 bg-zinc-50 border-b border-hairline border-zinc-200 flex justify-between items-center flex-wrap gap-2">
        {" "}
        <div>
          {" "}
          <div className="text-14 font-medium tracking-label uppercase text-ink-primary">
            VISIT {visit.visit} — {visitTabMeta(visit).headingMonth.toUpperCase()}
          </div>{" "}
        </div>{" "}
        <TierDotsV2
          tiers={visit.tiers}
          tier4x={visit.tier_4x}
          tier6x={visit.tier_6x}
          tier9x={visit.tier_9x}
        />{" "}
      </div>{" "}
      <div className="px-4 py-3">
        {(visit.visit_type || visit.main_goal) && (
          <div className="mb-3 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2">
            {visit.visit_type && (
              <div className="text-11 font-medium u-label text-ink-tertiary mb-1">
                {visit.visit_type}
              </div>
            )}
            {visit.main_goal && (
              <div className="text-12 text-ink-secondary leading-normal">
                {visit.main_goal}
              </div>
            )}
          </div>
        )}
        <ProtocolMixTable mixRates={visit.mixRates} />
        {" "}
        <div className="mb-3 rounded-sm border-hairline border-zinc-200 overflow-hidden">
          {" "}
          <div className="text-11 font-medium u-label text-ink-tertiary px-3 py-1.5 bg-zinc-50 border-b border-hairline border-zinc-200">
            Primary Applications
          </div>
          <div className="px-3 py-1">
            {primaryProducts.map((p, i) => (
              <ProductLineRow key={i} line={p} />
            ))}
          </div>
        </div>
        {secondaryProducts.length > 0 && (
          <div className="mb-3 rounded-sm border-hairline border-zinc-200 overflow-hidden">
            {" "}
            <div className="text-11 font-medium u-label text-ink-tertiary px-3 py-1.5 bg-zinc-50 border-b border-hairline border-zinc-200">
              Conditional / Spot Treatments
            </div>
            <div className="px-3 py-1">
              {secondaryProducts.map((p, i) => (
                <ProductLineRow key={i} line={p} muted />
              ))}
            </div>
          </div>
        )}
        {warnings.length > 0 && (
          <div className="mb-3">
            {warnings.map((w, i) => (
              <div
                key={i}
                className="flex items-start gap-1.5 mb-1 px-2.5 py-1.5 rounded bg-alert-bg border border-hairline border-alert-fg/30"
              >
                {" "}
                <span className="text-alert-fg text-13 flex-shrink-0">
                  !
                </span>{" "}
                <span className="text-12 text-alert-fg leading-normal">
                  {w}
                </span>{" "}
              </div>
            ))}
          </div>
        )}
        {/* codex round-4 P1: a technician's /programs response is projected
            server-side (viewerRole:'technician', no material/labor/
            conditional cost fields) — hide the cost strip rather than
            render "—" for every figure. */}
        {!pricingRestricted && (
        <div className="flex gap-3 flex-wrap items-center px-3 py-2 bg-zinc-50 rounded border border-hairline border-zinc-200">
          {" "}
          <div className="text-12 text-ink-tertiary">
            Materials:{" "}
            <span className="font-mono u-nums text-ink-primary font-medium">
              {formatProtocolCost(visit.material_cost)}
            </span>{" "}
          </div>
          {Number.isFinite(conditionalCost) && (
            <div className="text-12 text-ink-tertiary">
              Spot reserve:{" "}
              <span className="font-mono u-nums text-ink-primary font-medium">
                ${conditionalCost.toFixed(2)}
              </span>{" "}
            </div>
          )}
          <div className="text-12 text-ink-tertiary">
            Labor:{" "}
            <span className="font-mono u-nums text-ink-primary font-medium">
              {formatProtocolCost(visit.labor_cost)}
            </span>{" "}
          </div>
          {hasNumericCost && (
            <div className="ml-auto text-13 text-ink-primary font-medium font-mono u-nums">
              {Number.isFinite(laborCost)
                ? `Expected: $${expectedTotal.toFixed(2)}`
                : `Materials + reserve: $${expectedTotal.toFixed(2)}`}
            </div>
          )}
        </div>
        )}
        {visit.notes && stripLegacyBoilerplate(visit.notes) && (
          <div className="mt-2.5 text-12 text-ink-tertiary leading-normal px-2.5 py-2 bg-zinc-50 rounded">
            {stripLegacyBoilerplate(visit.notes)}
          </div>
        )}
      </div>{" "}
    </Card>
  );
}

function fmtNumber(value, suffix = "") {
  if (value == null || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 3 })}${suffix}`;
}

function fmtMoney(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function groupText(groups = {}) {
  return [
    groups.frac ? `FRAC ${groups.frac}` : null,
    groups.irac ? `IRAC ${groups.irac}` : null,
    groups.hrac ? `HRAC ${groups.hrac}` : null,
    groups.moa ? `MOA ${groups.moa}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function LabelLinks({ product, className }) {
  const labelLink = productLabelLink(product);
  if (!labelLink && !product?.sdsUrl) return null;
  return (
    <div className={cn("flex gap-2 flex-wrap", className)}>
      {labelLink && (
        <a
          href={labelLink.href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center text-14 underline text-ink-primary hover:text-zinc-900"
        >
          {labelLink.text} ↗
        </a>
      )}
      {product?.sdsUrl && (
        <a
          href={product.sdsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center text-14 underline text-ink-primary hover:text-zinc-900"
        >
          SDS ↗
        </a>
      )}
    </div>
  );
}

// A sprayer number's neutral note (severity note: owner 2026-11-27) shows as plain text; every other warning is an alert.
function splitWarnings(warnings) {
  const list = warnings || [];
  return { notes: list.filter((w) => w.severity === "note"), alerts: list.filter((w) => w.severity !== "note") };
}

export function ProtocolMixCard({
  plan,
  selectedConditionalIds,
  onToggleConditional,
}) {
  if (!plan) return null;
  const selectedItems = plan.selectedItems || [];
  // codex round-3 P2: a technician response has viewerRole:'technician' and
  // no materialCostSummary at all (server-side price projection) — that is
  // NOT the same thing as "nothing is priced yet", so the Material Cost
  // card/column is hidden rather than shown as a fabricated "0/N priced".
  const pricingRestricted = plan.viewerRole === "technician";
  const materialSummary = plan.materialCostSummary || {};
  const materialTotal =
    materialSummary.pricedLineCount > 0 ? materialSummary.total : null;
  const fullTankLabel = plan.equipment?.tankCapacityGal
    ? `${fmtNumber(plan.equipment.tankCapacityGal, " gal")} tank`
    : "Full tank";
  const items = plan.items || [];
  const warnings = splitWarnings(plan.warnings);
  // Without calibrated equipment every rate cell is "—"; the columns (and
  // the phone card's rate strip) are dropped in favour of one explanation.
  const hasAnyMix = items.some(
    (item) =>
      item.jobMix || item.plannedMix || item.fullTankMix || item.plannedFullTankMix || tankFillLines(item).length,
  );
  const rows = items.map((item, idx) => {
    const productId = item.product?.id;
    const checked = item.conditional ? selectedConditionalIds.includes(String(productId)) || item.selected : true;
    const areaMix = item.jobMix || item.plannedMix;
    const tankMix = item.fullTankMix || item.plannedFullTankMix;
    const plannedOnly = !item.jobMix && !!item.plannedMix;
    const numClass = plannedOnly
      ? "u-nums text-13 text-ink-tertiary"
      : "u-nums text-13 font-medium text-zinc-900";
    const dash = <div className="u-nums text-13 font-medium text-zinc-900">—</div>;
    return {
      key: `${idx}-${item.raw}`,
      hasProduct: !!item.product,
      product: (
        <div className="flex items-start gap-2 [overflow-wrap:anywhere]">
          {item.conditional && productId && (
            <input
              type="checkbox"
              checked={checked}
              onChange={() => onToggleConditional(productId)}
              className="mt-0.5 h-4 w-4 accent-zinc-900"
              aria-label={`Select ${item.product.name}`}
            />
          )}
          <BesideProductPhoto top productId={productId}>
            <div className="text-13 font-medium text-zinc-900">
              {item.product?.name || item.raw}
            </div>
            <div className="text-11 text-ink-secondary leading-normal mt-1">
              {item.raw}
            </div>
            {/* The same lines as the tank card, by product id: each Do not mix or Caution pair of this line's tank. */}
            {directionLines(itemMixWarnings(item, plan), { productId, verdicts: ["never", "caution"] }).map((text) => (
              <div key={text} className="text-11 font-medium text-alert-fg leading-normal mt-1">{text}</div>
            ))}
            <div className="mt-1 flex gap-1.5 flex-wrap">
              {(item.fieldHold || item.conditional) && (
                <Badge tone="neutral">{item.fieldHold ? "On hold" : checked ? "Selected" : "Optional"}</Badge>
              )}
              {!item.matched &&
                (item.taskLine ? (
                  <Badge tone="neutral">Task / Scout</Badge>
                ) : (
                  <Badge tone="alert">Unmatched</Badge>
                ))}
              {item.product?.requiresSurfactant && (
                <Badge tone="neutral">Surfactant Required</Badge>
              )}
            </div>
            {item.unavailable && (
              <div className="text-11 text-alert-fg leading-normal mt-1">
                {item.unavailable.reason}
              </div>
            )}
            {item.spot && (
              <div className="text-11 text-ink-secondary leading-normal mt-1">
                {item.spot.reference ? `${item.spot.reference}. ` : ""}
                {item.spot.note}
              </div>
            )}
          </BesideProductPhoto>
        </div>
      ),
      label: (
        <div>
          <div className="text-12 text-ink-primary">
            {item.product?.activeIngredient || "—"}
          </div>
          {groupText(item.product?.groups) && (
            <div className="text-11 text-ink-secondary mt-1">
              {groupText(item.product.groups)}
            </div>
          )}
          {(item.product?.reiHours || item.product?.rainfastMinutes) && (
            <div className="text-11 text-ink-secondary mt-1">
              {item.product.reiHours ? `REI ${item.product.reiHours}h` : ""}
              {item.product.reiHours && item.product.rainfastMinutes ? " · " : ""}
              {item.product.rainfastMinutes
                ? `Rainfast ${item.product.rainfastMinutes}m`
                : ""}
            </div>
          )}
          {item.product?.excludedTurfSpecies?.length > 0 && (
            <div className="text-11 text-alert-fg mt-1">
              Excludes: {item.product.excludedTurfSpecies.join(", ")}
            </div>
          )}
          <LabelLinks product={item.product} className="mt-1" />
        </div>
      ),
      areaMix: areaMix ? (
        <>
          <div className={numClass}>
            {fmtNumber(areaMix.amount)} {areaMix.amountUnit || ""}
          </div>
          <div className="text-11 text-ink-secondary">
            {fmtNumber(areaMix.ratePer1000)} {areaMix.rateUnit || ""}/1K
          </div>
          {plannedOnly && (
            <div className="text-11 text-ink-tertiary">if triggered</div>
          )}
        </>
      ) : (
        dash
      ),
      matCost: (
        <>
          <div className={numClass}>{fmtMoney(areaMix?.materialCost)}</div>
          {areaMix?.materialCostSource && (
            <div className="text-11 text-ink-tertiary">inventory</div>
          )}
        </>
      ),
      tankMix: tankMix ? (
        <>
          <div className={numClass}>
            {fmtNumber(tankMix.amount)} {tankMix.amountUnit || ""}
          </div>
          <div className="text-11 text-ink-secondary">
            {fmtNumber(tankMix.carrierGallons, " gal carrier")}
          </div>
        </>
      ) : (
        <TankFillList lines={tankFillLines(item)} numClass={numClass} dash={dash} />
      ),
    };
  });

  return (
    <div className="flex flex-col gap-3">
      {plan.blocks?.length > 0 && (
        <div
          role="alert"
          className="rounded-md border border-hairline border-alert-fg/30 bg-alert-bg px-3 py-2"
        >
          <div className="text-13 font-medium text-alert-fg">Mix warnings</div>
          {plan.blocks.map((b) => (
            <div
              key={`${b.code}-${b.productId}`}
              className="text-12 text-alert-fg leading-normal"
            >
              {b.message}
            </div>
          ))}
        </div>
      )}
      {warnings.notes.length > 0 && (
        <div className="text-14 text-ink-secondary leading-normal">
          {warnings.notes.map((w, index) => <div key={`${w.code}-${index}`}>{w.message}</div>)}
        </div>
      )}
      {warnings.alerts.length > 0 && (
        <div className="rounded-md border border-hairline border-alert-fg/30 bg-alert-bg px-3 py-2">
          {warnings.alerts.map((w, index) => (
            <div key={`${w.code}-${index}`} className="text-12 text-alert-fg leading-normal">
              {" "}
              <span className="font-medium">{w.code.replace(/_/g, " ")}:</span>{" "}
              {w.message}
            </div>
          ))}
        </div>
      )}
      <Card className="overflow-hidden">
        {" "}
        <div className="px-4 py-3 border-b border-hairline border-zinc-200 bg-zinc-50 flex flex-wrap items-center justify-between gap-2">
          {" "}
          <div>
            {" "}
            <div className="text-14 font-medium tracking-label uppercase text-ink-primary">
              VISIT {plan.visit?.visit} — {plan.month?.toUpperCase()}
            </div>{" "}
          </div>{" "}
          <div className="flex gap-2 flex-wrap">
            {" "}
            <Badge tone={plan.equipment ? "neutral" : "alert"}>
              {plan.equipment?.systemName || "No sprayer selected"}
            </Badge>
            {plan.equipment?.carrierGalPer1000 && (
              <Badge tone="neutral">
                {fmtNumber(plan.equipment.carrierGalPer1000, " gal/1K")}
              </Badge>
            )}
          </div>{" "}
        </div>{" "}
        <div className="p-4">
          {" "}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            {" "}
            <div className="rounded-sm border-hairline border-zinc-200 p-3">
              {" "}
              <div className="u-label text-ink-tertiary">
                Selected Area
              </div>{" "}
              <div className="u-nums text-16 font-medium text-zinc-900">
                {fmtNumber(plan.areaSqft, " sq ft")}
              </div>{" "}
            </div>{" "}
            <div className="rounded-sm border-hairline border-zinc-200 p-3">
              {" "}
              <div className="u-label text-ink-tertiary">Carrier</div>{" "}
              <div className="u-nums text-16 font-medium text-zinc-900">
                {fmtNumber(plan.equipment?.carrierGalPer1000, " gal/1K")}
              </div>{" "}
            </div>{" "}
            <div className="rounded-sm border-hairline border-zinc-200 p-3">
              {" "}
              <div className="u-label text-ink-tertiary">
                Tank Coverage
              </div>{" "}
              <div className="u-nums text-16 font-medium text-zinc-900">
                <TankCoverage equipment={plan.equipment} />
              </div>{" "}
            </div>{" "}
            {!pricingRestricted && (
              <div className="rounded-sm border-hairline border-zinc-200 p-3">
                {" "}
                <div className="u-label text-ink-tertiary">
                  Material Cost
                </div>{" "}
                <div className="u-nums text-16 font-medium text-zinc-900">
                  {fmtMoney(materialTotal)}
                </div>
                <div className="text-11 text-ink-tertiary mt-0.5">
                  {materialSummary.pricedLineCount || 0}/{materialSummary.selectedLineCount ?? selectedItems.length} lines priced
                </div>{" "}
              </div>
            )}{" "}
          </div>{" "}
          <div className="text-12 text-ink-secondary leading-normal mb-4">
            {plan.visit?.objective || "No objective available for this visit."}
          </div>{" "}
          {!hasAnyMix && !plan.equipment?.carrierGalPer1000 && !plan.blocks?.length && (
            <div className="mb-3 text-12 text-ink-tertiary">
              Area mix, material cost and tank amounts appear once a sprayer is selected.
            </div>
          )}
          {/* md+: the table. Phones: one card per product (below) — the
              five-column table only fit by scrolling sideways, which hid
              the label/safety column and the rates. */}
          <div className="hidden md:block overflow-x-auto border-hairline border-zinc-200 rounded-md">
            <table className="w-full border-collapse">
              <thead className="bg-zinc-50">
                <tr>
                  <th className="px-3 py-2 text-left text-11 u-label text-ink-tertiary">
                    Product
                  </th>
                  <th className="px-3 py-2 text-left text-11 u-label text-ink-tertiary">
                    Label / Safety
                  </th>
                  {hasAnyMix && (
                    <>
                      <th className="px-3 py-2 text-right text-11 u-label text-ink-tertiary">
                        Area Mix
                      </th>
                      {!pricingRestricted && (
                        <th className="px-3 py-2 text-right text-11 u-label text-ink-tertiary">
                          Mat$
                        </th>
                      )}
                      <th className="px-3 py-2 text-right text-11 u-label text-ink-tertiary">
                        {fullTankLabel}
                      </th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.key}
                    className="border-t border-hairline border-zinc-100 align-top"
                  >
                    <td className="px-3 py-3 min-w-[260px]">{row.product}</td>
                    <td className="px-3 py-3 min-w-[220px]">{row.label}</td>
                    {hasAnyMix && (
                      <>
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          {row.areaMix}
                        </td>
                        {!pricingRestricted && (
                          <td className="px-3 py-3 text-right whitespace-nowrap">
                            {row.matCost}
                          </td>
                        )}
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          {row.tankMix}
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="md:hidden flex flex-col gap-2">
            {rows.map((row) => (
              <div
                key={row.key}
                className="rounded-md border-hairline border-zinc-200 p-3 flex flex-col gap-2"
              >
                {row.product}
                {row.hasProduct && row.label}
                {hasAnyMix && (
                  <div className={`grid ${pricingRestricted ? "grid-cols-2" : "grid-cols-3"} gap-2 border-t border-hairline border-zinc-100 pt-2`}>
                    <div>
                      <div className="u-label text-ink-tertiary">Area mix</div>
                      {row.areaMix}
                    </div>
                    {!pricingRestricted && (
                      <div>
                        <div className="u-label text-ink-tertiary">Mat$</div>
                        {row.matCost}
                      </div>
                    )}
                    <div>
                      <div className="u-label text-ink-tertiary">{fullTankLabel}</div>
                      {row.tankMix}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>{" "}
      </Card>{" "}
      <Card className="overflow-hidden">
        {" "}
        <div className="px-4 py-3 border-b border-hairline border-zinc-200 bg-zinc-50">
          {" "}
          <div className="text-13 font-medium text-zinc-900">
            Mixing order
          </div>{" "}
        </div>{" "}
        <div className="p-4 space-y-2">
          {plan.mixingOrder?.length ? (
            <MixOrderSteps steps={plan.mixingOrder} tanks={sheetTanks(plan).base} mixCheck={plan.mixCheck} nameClass="text-13" textClass="text-12" />
          ) : plan.blocks?.length ? (
            <div className="text-13 text-alert-fg">
              {plan.blocks.map((b) => b.message).join(" ")}
            </div>
          ) : (
            <div className="text-13 text-ink-secondary">
              Select a sprayer and products to build a mixing order.
            </div>
          )}
        </div>{" "}
      </Card>{" "}
      {plan.bermudaMixingOrder?.length > 0 && (
        <Card className="overflow-hidden">
          <div className="px-4 py-3 border-b border-hairline border-zinc-200 bg-zinc-50">
            <div className="text-14 font-medium text-zinc-900">Bermuda backpack mix</div>
          </div>
          <div className="p-4 space-y-2">
            <MixOrderSteps steps={plan.bermudaMixingOrder} tanks={[sheetTanks(plan).bermuda]} mixCheck={plan.mixCheck} nameClass="text-14" textClass="text-14" />
          </div>
        </Card>
      )}
      <ProductLabelsCard items={plan.items} />{" "}
    </div>
  );
}

// A mixing order, its verdicts from the sheet's one path (mixOrderWarnings: each tank on its own, by product id). Every non-Yes line
// (Do not mix, Caution, jar test, no rule) comes before the steps, and a "Do not mix" line also sits directly under each step
// it concerns. The steps, their numbers and text, every product and its amount line stay as sent (owner 2026-11-26).
function MixOrderSteps({ steps, tanks, mixCheck, nameClass, textClass }) {
  const warnings = mixOrderWarnings(steps, tanks, mixCheck);
  const ordered = [...warnings.filter((warning) => warning.replacesLine), ...warnings.filter((warning) => !warning.replacesLine)];
  return (
    <>
      {ordered.map((warning) => (
        <div key={warning.text} className={`${textClass} ${warning.replacesLine ? "font-medium text-alert-fg" : warning.verdict === "unknown" ? "text-zinc-700" : "text-alert-fg"}`}>{warning.text}</div>
      ))}
      {steps.map((step) => (
        <div
          key={`${step.step}-${step.productId}`}
          className="flex gap-3 rounded-sm border-hairline border-zinc-200 p-3"
        >
          <div className="h-6 w-6 rounded-xs bg-zinc-900 text-white text-12 u-nums flex items-center justify-center flex-shrink-0">
            {step.step}
          </div>
          <BesideProductPhoto top productId={step.productId}>
            <div className={`${nameClass} font-medium text-zinc-900`}>{step.productName}</div>
            <div className={`${textClass} text-ink-secondary leading-normal mt-1`}>{step.instruction}</div>
            {directionLines(warnings, { productId: step.productId }).map((text) => (
              <div key={text} className={`${textClass} font-medium text-alert-fg mt-1`}>{text}</div>
            ))}
          </BesideProductPhoto>
        </div>
      ))}
    </>
  );
}

function ProductLabelsCard({ items }) {
  const seen = new Set();
  const products = (items || [])
    .map((item) => item.product)
    .filter((product) => {
      if (!product?.id || seen.has(String(product.id))) return false;
      seen.add(String(product.id));
      return true;
    });
  if (!products.length) return null;

  return (
    <Card className="overflow-hidden">
      {" "}
      <div className="px-4 py-3 border-b border-hairline border-zinc-200 bg-zinc-50">
        {" "}
        <div className="text-13 font-medium text-zinc-900">
          Product labels
        </div>{" "}
        <div className="text-11 text-ink-tertiary mt-0.5">
          Label and SDS documents for every product in this visit
        </div>{" "}
      </div>{" "}
      <div className="p-4 space-y-2">
        {products.map((product) => {
          const labelLink = productLabelLink(product);
          return (
            <div
              key={product.id}
              className="rounded-sm border-hairline border-zinc-200 p-3 flex flex-col md:flex-row md:items-start gap-2 md:gap-4"
            >
              {" "}
              <BesideProductPhoto productId={product.id}>
                <div className="text-13 font-medium text-zinc-900">
                  {product.name}
                </div>{" "}
                <div className="text-11 text-ink-secondary mt-0.5">
                  <MakerName of={product.manufacturer}>
                    {[
                      product.manufacturer,
                      product.activeIngredient,
                      EPA_REG_PATTERN.test(
                        String(product.epaRegNumber || "").trim(),
                      )
                        ? `EPA Reg. No. ${String(product.epaRegNumber).trim()}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "—"}
                  </MakerName>
                </div>
                {product.labelSourceNote && (
                  <div className="text-11 text-ink-tertiary mt-1 leading-normal">
                    {product.labelSourceNote}
                  </div>
                )}
              </BesideProductPhoto>{" "}
              <div className="flex gap-2 flex-wrap flex-shrink-0 md:pt-0.5">
                {labelLink || product.sdsUrl ? (
                  <LabelLinks product={product} />
                ) : (
                  <span className="text-11 text-ink-tertiary">
                    No label document on file
                  </span>
                )}
              </div>{" "}
            </div>
          );
        })}
      </div>{" "}
    </Card>
  );
}

// No sprayer picked and the big tanks differ: each tank's full-tank fill or coverage, named (protocolTankOptions.js).
function TankFillList({ lines, numClass, dash }) {
  if (!lines.length) return dash;
  return lines.map((line) => <div key={line} className={numClass}>{line}</div>);
}
function TankCoverage({ equipment }) {
  const lines = tankCoverageLines(equipment);
  if (!lines.length) return fmtNumber(equipment?.tankCoverageSqft, " sq ft");
  return lines.map((line) => <div key={line} className="text-12">{line}</div>);
}

export default function ProtocolReferenceTabV2() {
  const [programs, setPrograms] = useState(null);
  const [catalogError, setCatalogError] = useState(false);
  const [catalogReload, setCatalogReload] = useState(0);
  const [selectedTrack, setSelectedTrack] = useState(null);
  const [trackData, setTrackData] = useState(null);
  // codex round-4 P1: the /programs response is role-projected server-side;
  // its viewerRole tag drives the Mat$/Lab$ column + cost-strip hiding below.
  const [trackViewerRole, setTrackViewerRole] = useState(null);
  const [trackError, setTrackError] = useState(null);
  // Monotonic id of the latest protocol request: a slow earlier selection
  // must not install its data (or its failure rollback) over a later one.
  const trackRequestRef = useRef(0);
  // Last selection that actually loaded — what a failed request rolls back
  // to (the in-flight selection at request time may itself never resolve).
  const lastLoadedRef = useRef({ key: null, data: null });
  const [loading, setLoading] = useState(true);
  const [showFullCalendar, setShowFullCalendar] = useState(false);
  const [showDetailedMix, setShowDetailedMix] = useState(false);
  const [selectedMonth, setSelectedMonth] = useState(() => Number(new Intl.DateTimeFormat("en-US", { month: "numeric", timeZone: "America/New_York" }).format(new Date())));
  // Service-program visit picked from the Treatment strip; null = the
  // month-matched visit.
  const [selectedVisitIdx, setSelectedVisitIdx] = useState(null);
  const [equipmentOptions, setEquipmentOptions] = useState([]);
  const [equipmentSystemId, setEquipmentSystemId] = useState("");
  const [lawnSqft, setLawnSqft] = useState(10000);
  const [mixPlan, setMixPlan] = useState(null);
  const [mixLoading, setMixLoading] = useState(false);
  const [mixError, setMixError] = useState("");
  const [selectedConditionalIds, setSelectedConditionalIds] = useState([]);

  const lawnTracks = (programs?.lawn?.tracks?.length
    ? programs.lawn.tracks
    : FALLBACK_LAWN_TRACKS).filter((track) => track.key === "st_augustine").map(track => ({ ...track, name: "Lawn" }));
  const servicePrograms = programs?.programs?.length
    ? programs.programs
    : FALLBACK_SERVICE_PROGRAMS;
  const lawnTrackKeys = lawnTracks.map((t) => t.key);
  const isLawnTrack = selectedTrack && lawnTrackKeys.includes(selectedTrack);
  const isServiceProgram = selectedTrack && !isLawnTrack;
  const pricingRestricted = trackViewerRole === "technician";

  const loadTrack = async (key) => {
    const requestId = ++trackRequestRef.current;
    const isCurrent = () => requestId === trackRequestRef.current;
    setSelectedTrack(key);
    setTrackData(null);
    setTrackError(null);
    setShowFullCalendar(false);
    const param = lawnTrackKeys.includes(key)
      ? `track=${key}`
      : `program=${key}`;
    try {
      const d = await adminFetch(`/admin/protocols/programs?${param}`);
      if (!isCurrent()) return;
      const data = d.track || d.program;
      lastLoadedRef.current = { key, data };
      setTrackData(data);
      setTrackViewerRole(d.viewerRole || null);
      setSelectedConditionalIds([]);
      // Reset the treatment pick only on a successful load, so a failed
      // switch restores the visit the user was reading.
      setSelectedVisitIdx(null);
    } catch (e) {
      if (!isCurrent()) return;
      // Restore the previous selection and offer a direct retry.
      setSelectedTrack(lastLoadedRef.current.key);
      setTrackData(lastLoadedRef.current.data);
      setTrackError({ key, message: e?.message || "Request failed" });
    }
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setCatalogError(false);
    adminFetch("/admin/protocols/programs")
      .then(async (d) => {
        if (cancelled) return;
        setPrograms(d);
        const tracks = (d?.lawn?.tracks?.length
          ? d.lawn.tracks
          : FALLBACK_LAWN_TRACKS).filter((track) => track.key === "st_augustine");
        const defaultTrack =
          tracks.find((t) => t.key === "st_augustine")?.key || tracks[0]?.key;
        if (defaultTrack) {
          try {
            const param = `track=${defaultTrack}`;
            const track = await adminFetch(
              `/admin/protocols/programs?${param}`,
            );
            if (!cancelled) {
              lastLoadedRef.current = { key: defaultTrack, data: track.track || track.program };
              setSelectedTrack(defaultTrack);
              setTrackData(track.track || track.program);
              setTrackViewerRole(track.viewerRole || null);
            }
          } catch {
            // Leave the selector visible; a manual click can retry the track fetch.
          }
        }
        if (!cancelled) setLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          setCatalogError(true);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [catalogReload]);

  useEffect(() => {
    adminFetch("/admin/equipment-systems/calibrations")
      .then((d) => {
        // No sprayer is picked for the technician (owner 2026-11-27: the big tanks are on different numbers): the sheet then shows
        // each tank's amount until one is chosen.
        setEquipmentOptions(d.calibrations || []);
      })
      .catch(() => setEquipmentOptions([]));
  }, []);

  useEffect(() => {
    if (!selectedTrack || !isLawnTrack) return;
    let cancelled = false;
    const params = new URLSearchParams({
      track: selectedTrack,
      month: String(selectedMonth),
      lawnSqft: String(lawnSqft || 0),
    });
    if (equipmentSystemId) params.set("equipmentSystemId", equipmentSystemId);
    if (selectedConditionalIds.length)
      params.set(
        "selectedConditionalProductIds",
        selectedConditionalIds.join(","),
      );
    setMixLoading(true);
    setMixError("");
    adminFetch(`/admin/protocols/lawn-mix?${params.toString()}`)
      .then((d) => {
        if (!cancelled) setMixPlan(d);
      })
      .catch((error) => {
        if (!cancelled) {
          setMixPlan(null);
          setMixError(error.message || "Mixing reference could not be loaded.");
        }
      })
      .finally(() => {
        if (!cancelled) setMixLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    selectedTrack,
    selectedMonth,
    equipmentSystemId,
    lawnSqft,
    selectedConditionalIds,
    isLawnTrack,
  ]);

  function toggleConditional(productId) {
    setSelectedConditionalIds((prev) =>
      prev.includes(String(productId))
        ? prev.filter((id) => id !== String(productId))
        : [...prev, String(productId)],
    );
  }

  if (loading) {
    return (
      <div className="text-ink-tertiary p-10 text-center text-13">
        Loading protocols…
      </div>
    );
  }

  if (catalogError) {
    return (
      <Card className="px-5 py-6 text-center">
        <div role="alert" className="text-14 text-alert-fg mb-3">
          Failed to load protocol catalog
        </div>
        <Button onClick={() => setCatalogReload(value => value + 1)}>
          Retry
        </Button>
      </Card>
    );
  }

  const currentMonthAbbr = MONTH_NAMES[selectedMonth - 1];
  const visits = trackData?.visits || [];
  const matchedVisitIdx = Math.max(0, visits.findIndex((v) => v.month === currentMonthAbbr));
  const treatmentIdx = selectedVisitIdx ?? matchedVisitIdx;
  const currentVisit = selectedVisitIdx != null
    ? visits[selectedVisitIdx]
    : visits.find((v) => v.month === currentMonthAbbr) ||
      (isServiceProgram ? visits[0] : null);
  const programItems = [
    ...lawnTracks.map((t) => ({ ...t, meta: `${t.visits} visits` })),
    ...servicePrograms.map((p) => ({ ...p, meta: `${p.visits} templates` })),
  ].map((t) => {
    const value = programDisplayName(t.name || t.key);
    return { key: t.key, label: t.meta, value, ariaLabel: `${value}, ${t.meta}` };
  });
  const monthItems = MONTH_NAMES.map((m, i) => ({ key: i + 1, value: m }));
  // A lawn track whose catalog payload carries its own safety_rules (the v13
  // program, GATE_LAWN_V13) shows those; every other lawn track keeps the
  // static list.
  const safetyRules = isLawnTrack
    ? trackData?.safety_rules || TRACK_SAFETY_RULES[selectedTrack] || []
    : trackData?.safety_rules || [];

  return (
    <div className="flex flex-col gap-4">
      {/* Program picker: one scan strip (lawn tracks, then the service
          programs). It scrolls inside its own box at any width, so the
          field-guide layout needs no side column for it. */}
      <div>
        <div className="px-1 pb-1.5 text-14 uppercase tracking-label font-medium text-zinc-900">
          Program
        </div>
        <ScanStrip
          className="md:flex-wrap md:overflow-visible"
          items={programItems}
          selectedKey={selectedTrack}
          onSelect={(key) => key !== selectedTrack && loadTrack(key)}
          ariaLabel="Program"
        />
        {trackError && (
          <div
            role="alert"
            className="mt-2 flex flex-wrap items-center gap-2 text-12 text-alert-fg"
          >
            <span>Couldn't load that protocol: {trackError.message}</span>
            <Button
              size="sm"
              onClick={() => loadTrack(trackError.key)}
            >
              Retry
            </Button>
          </div>
        )}
      </div>
      {trackData?.fieldGuideEnabled && <Card className="p-4 md:p-6">
        <ScanStrip
          className="mb-5"
          items={monthItems}
          selectedKey={selectedMonth}
          onSelect={setSelectedMonth}
          ariaLabel="Treatment month"
        />
        {currentVisit?.fieldGuide && <TreeShrubFieldGuide key={currentVisit.month} guide={currentVisit.fieldGuide} safetyRules={safetyRules} />}
        {trackData.notes?.length > 0 && <details className="mt-4 text-14 text-ink-secondary">
          <summary className="min-h-11 flex items-center cursor-pointer text-ink-primary">Program notes</summary>
          <ul className="space-y-3 list-disc pl-5">{trackData.notes.map(note => <li key={note}>{note}</li>)}</ul>
        </details>}
      </Card>}
      {trackData && !trackData.fieldGuideEnabled && (
        <div className="flex flex-col gap-3">
          {/* Month / equipment / area controls — lawn tracks only; service
              programs have no mix inputs, so no (empty) card for them. */}
          {isLawnTrack && (
          <Card className="overflow-hidden">
            <div className="px-4 py-3 flex flex-col gap-3">
                <div>
                  <div className="px-1 pb-1.5 text-14 uppercase tracking-label font-medium text-zinc-900">
                    Month
                  </div>
                  <ScanStrip
                    items={monthItems}
                    selectedKey={selectedMonth}
                    onSelect={setSelectedMonth}
                    ariaLabel="Month"
                  />
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    {" "}
                    <label className="u-label text-ink-tertiary block mb-1">
                      Equipment
                    </label>{" "}
                    <Select
                      value={equipmentSystemId}
                      onChange={(e) => setEquipmentSystemId(e.target.value)}
                    >
                      {" "}
                      <option value="">Auto-select sprayer</option>
                      {equipmentOptions.map((row) => (
                        <option key={row.id} value={row.equipment_system_id}>
                          {row.system_name} ·{" "}
                          {fmtNumber(row.carrier_gal_per_1000, " gal/1K")}
                        </option>
                      ))}
                    </Select>{" "}
                  </div>{" "}
                  <div>
                    {" "}
                    <label className="u-label text-ink-tertiary block mb-1">
                      Treatment Area
                    </label>{" "}
                    <Input
                      type="number"
                      min="0"
                      step="500"
                      value={lawnSqft}
                      onChange={(e) => setLawnSqft(e.target.value)}
                    />{" "}
                  </div>{" "}
                  <div className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2">
                    {" "}
                    <div className="u-label text-ink-tertiary">
                      Tank Coverage
                    </div>{" "}
                    <div className="u-nums text-14 font-medium text-zinc-900">
                      <TankCoverage equipment={mixPlan?.equipment} />
                    </div>{" "}
                  </div>{" "}
                </div>
            </div>{" "}
          </Card>
          )}
          {!isLawnTrack && safetyRules.length > 0 && (
            <div className="flex flex-wrap gap-2 px-3.5 py-2.5 bg-alert-bg border border-hairline border-alert-fg/30 rounded-md items-center">
              {" "}
              <span className="text-12 font-medium u-label text-alert-fg mr-1 flex-shrink-0">
                SAFETY
              </span>
              {safetyRules.map((rule, i) => (
                <Badge key={i} tone="alert" className="h-auto min-h-5 whitespace-normal text-left py-0.5 leading-snug">
                  {rule}
                </Badge>
              ))}
            </div>
          )}
          {mixError && isLawnTrack && <div role="alert" className="text-14 text-alert-fg">{mixError}</div>}
          {isLawnTrack &&
            (mixLoading ? (
              <Card className="px-5 py-4 text-center text-13 text-ink-tertiary">
                Calculating mix…
              </Card>
            ) : (
              mixPlan && <>
                <ProtocolTankSheet plan={mixPlan} safetyRules={safetyRules} />
                <Button variant="ghost" aria-expanded={showDetailedMix} className="w-full justify-center" onClick={() => setShowDetailedMix((value) => !value)}>
                  {showDetailedMix ? "Hide application details" : "Application details & conditional products"}
                </Button>
                {showDetailedMix && <ProtocolMixCard
                  plan={mixPlan}
                  selectedConditionalIds={selectedConditionalIds}
                  onToggleConditional={toggleConditional}
                />}
              </>
            ))}
          {isServiceProgram && trackData.visits?.length > 1 && (
            <div>
              <div className="px-1 pb-1.5 text-14 uppercase tracking-label font-medium text-zinc-900">
                Treatment
              </div>
              <ScanStrip
                className="md:flex-wrap md:overflow-visible"
                items={trackData.visits.map((v, i) => visitTabMeta(v, i).item)}
                selectedKey={treatmentIdx}
                onSelect={setSelectedVisitIdx}
                ariaLabel="Treatment"
              />
            </div>
          )}
          {isServiceProgram && currentVisit && (
            <CurrentVisitCardV2
              visit={currentVisit}
              isLawnTrack={isLawnTrack}
              pricingRestricted={pricingRestricted}
              descriptions={productDescriptionsFor(trackData)}
            />
          )}
          {!currentVisit && trackData.visits?.length > 0 && (
            <Card className="px-5 py-4 text-center">
              {" "}
              <div className="text-13 text-ink-tertiary">
                No visit mapped to {currentMonthAbbr} for this track.
              </div>{" "}
            </Card>
          )}
          <ProtocolTierLegend isLawnTrack={isLawnTrack} visits={trackData.visits} />
          <Button
            variant="ghost"
            aria-expanded={showFullCalendar}
            onClick={() => setShowFullCalendar((prev) => !prev)}
            className="w-full justify-center"
          >
            {showFullCalendar ? "Hide full calendar" : "View full calendar"}
          </Button>
          {showFullCalendar && (
            <Card className="overflow-hidden">
              {trackData.notes?.length > 0 && (
                <div className="px-5 py-3 border-b border-hairline border-zinc-200 bg-zinc-50">
                  {trackData.notes.map((n, i) => {
                    const isWarning = n.startsWith("\u26a0");
                    return (
                      <div
                        key={i}
                        className={cn(
                          "text-12 mb-1 leading-normal last:mb-0",
                          isWarning ? "text-alert-fg" : "text-ink-secondary",
                        )}
                      >
                        {n}
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="overflow-x-auto">
                {" "}
                <table className="w-full border-collapse">
                  <thead>
                    <tr className="border-b border-hairline border-zinc-200">
                      {[
                        { k: "#", cls: "text-center" },
                        { k: "Month", cls: "" },
                        { k: "Primary Applications", cls: "min-w-[250px]" },
                        { k: "Secondary / Conditional", cls: "min-w-[200px]" },
                        { k: "Mat$", cls: "text-right whitespace-nowrap", cost: true },
                        { k: "Lab$", cls: "text-right whitespace-nowrap", cost: true },
                        { k: "Tiers", cls: "" },
                        { k: "Notes / SOP", cls: "min-w-[200px]" },
                      ]
                        .filter((h) => !(pricingRestricted && h.cost))
                        .map((h) => (
                        <th
                          key={h.k}
                          className={cn(
                            "px-2.5 py-2 text-11 font-medium u-label text-ink-tertiary",
                            h.cls?.includes("text-") ? "" : "text-left",
                            h.cls,
                          )}
                        >
                          {h.k}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {trackData.visits?.map((v, i) => {
                      const isCurrentMonth = v.month === currentMonthAbbr;
                      return (
                        <tr
                          key={i}
                          className={cn(
                            "border-b border-hairline border-zinc-100",
                            isCurrentMonth && "bg-zinc-50",
                          )}
                        >
                          <td
                            className={cn(
                              "px-2.5 py-2 text-12 font-medium text-center align-top",
                              isCurrentMonth
                                ? "text-ink-primary"
                                : "text-ink-secondary",
                            )}
                          >
                            {v.visit}
                          </td>
                          <td className="px-2.5 py-2 text-12 font-medium text-ink-primary whitespace-nowrap align-top">
                            {v.month}
                            {isCurrentMonth && (
                              <span className="ml-1.5 text-11 font-medium u-label text-ink-primary">
                                NOW
                              </span>
                            )}
                          </td>
                          <td className="px-2.5 py-2 text-12 text-ink-primary align-top">
                            {parseProductLines(v.primary, productDescriptionsFor(trackData)).map((p, pi) => (
                              <CalendarLine key={pi} line={p} />
                            ))}
                          </td>
                          <td className="px-2.5 py-2 text-12 text-ink-secondary align-top">
                            {parseProductLines(v.secondary, productDescriptionsFor(trackData)).map((p, pi) => (
                              <CalendarLine key={pi} line={p} muted />
                            ))}
                            {/* A conditional swap of the visit's whole-lawn bag (the December potassium bag for a mapped large
                                patch, GATE_LAWN_DEC_LARGE_PATCH_K): the API sends the block only while its gate is live, so
                                this renders nothing otherwise. Shown as an IF line with the recipe's own words for the condition. */}
                            {Object.entries(v.swaps || {}).map(([key, swap]) => (
                              <div key={`swap-${key}`} data-testid="protocol-swap-line" className="mt-1">
                                {parseProductLines(swap.primary, productDescriptionsFor(trackData)).map((p, pi) => (
                                  <CalendarLine key={pi} line={{ ...p, conditional: true }} muted />
                                ))}
                                {swap.summary && <div className="text-12 text-ink-tertiary">{swap.summary}</div>}
                              </div>
                            ))}
                            {!v.secondary && !Object.keys(v.swaps || {}).length && "\u2014"}
                          </td>
                          {!pricingRestricted && (<>
                          <td className="px-2.5 py-2 text-12 font-mono u-nums text-ink-primary whitespace-nowrap align-top text-right">
                            {formatProtocolCost(v.material_cost)}
                            {Number.isFinite(parseFloat(v.conditional_cost)) &&
                              parseFloat(v.conditional_cost) > 0 && (
                                <div className="text-11 text-ink-tertiary">
                                  {/* Lawn material_cost is the 10,000 sqft
                                      basis; conditional_cost reserves derive
                                      from the ~4,500 sqft inline line costs —
                                      scale so both numbers in this cell share
                                      the Mat$ basis. Service programs
                                      (tree_shrub/pest) are per-property; no
                                      scaling. */}
                                  +$
                                  {(
                                    parseFloat(v.conditional_cost) *
                                    (isLawnTrack ? 10000 / 4500 : 1)
                                  ).toFixed(2)}{" "}
                                  spot
                                </div>
                              )}
                          </td>
                          <td className="px-2.5 py-2 text-12 font-mono u-nums text-ink-primary whitespace-nowrap align-top text-right">
                            {formatProtocolCost(v.labor_cost)}
                          </td>
                          </>)}
                          <td className="px-2.5 py-2 align-top">
                            {" "}
                            <TierDotsV2
                              tiers={v.tiers}
                              tier4x={v.tier_4x}
                              tier6x={v.tier_6x}
                              tier9x={v.tier_9x}
                            />{" "}
                          </td>
                          <td className="px-2.5 py-2 text-11 text-ink-tertiary whitespace-pre-wrap align-top">
                            {visitSopText(v) || "\u2014"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>{" "}
            </Card>
          )}
        </div>
      )}
      {!selectedTrack && (
        <Card className="px-10 py-10 text-center">
          {" "}
          <div className="text-14 font-medium text-ink-primary mb-1">
            Select a program above
          </div>{" "}
          <div className="text-13 text-ink-tertiary">
            View the full visit-by-visit protocol with products, rates, costs,
            and tier requirements.
          </div>{" "}
        </Card>
      )}
    </div>
  );
}
