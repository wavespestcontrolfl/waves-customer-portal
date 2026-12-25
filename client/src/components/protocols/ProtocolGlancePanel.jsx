// admin-ui-standard: v1
import { ProductPhotoById } from "../ProductPhoto";
import { Button, SearchInput } from "../ui";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getAdminAuthToken } from "../../lib/adminAuth";
import { formatGenericTag } from "../../lib/approved-product-generics";
import { SPRAYERS, formatMixAmount, partTankOptions, sprayersForMixRates } from "../../lib/protocol-mix-amounts";
import ProtocolTankSheet from "../../pages/admin/ProtocolTankSheet";
import { tankCoverageLines } from "../../pages/admin/protocolTankOptions";
import TreeShrubFieldGuide from "../admin/TreeShrubFieldGuide";
import ProtocolSopSheet from "./ProtocolSopSheet";
import ProtocolIntelligenceBar from "./ProtocolIntelligenceBar";
import SopLibrary from "./SopLibrary";
import "./protocol-glance.css";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ST_AUG_FALLBACK_RULES = [
  "Celsius WG: MAX 3 apps/year/property",
  "No SpeedZone on any St. Augustine lawn (Waves rule)",
  "Hold PGR/hot herbicide on stressed turf",
  "N blackout Jun 1 to Sep 30",
];
const BTN = (on, surface = false) => `pg-btn px-3 ${on ? "pg-btn-active" : (surface ? "pg-btn-surface" : "")}`;
const currentEtMonth = () => Number(new Intl.DateTimeFormat("en-US", { month: "numeric", timeZone: "America/New_York" }).format(new Date()));

function parseMonthNumber(value) {
  if (value == null || value === "") return null;
  const num = Number(value);
  if (Number.isInteger(num) && num >= 1 && num <= 12) return num;
  const idx = MONTH_NAMES.findIndex((m) => m.toLowerCase() === String(value).trim().slice(0, 3).toLowerCase());
  return idx >= 0 ? idx + 1 : null;
}

const programDisplayName = (name, key) => (key === "st_augustine" ? "Lawn" : String(name || key || "").replace(/ (Control |System )?Protocol$/i, "").trim());
const stripPriceTokens = (text) => (text ? String(text).replace(/\s*\([^)]*\$[^)]*\)/g, "").replace(/[<>]?\$\s?\d[\d,.]*/g, "").replace(/[ \t]{2,}/g, " ").replace(/[ \t]+(\n|$)/g, "$1").trim() : "");
const stripLegacyNotes = (notes) => stripPriceTokens(String(notes || "").replace(/\*{3}\s*Please make changes.*?(?:\*{3}|$)/gis, "").replace(/Please make changes to this appointment in the [\s\S]*?next sync\./gi, "").replace(/New customer\s*[-\u2013\u2014]\s*first (visit|time)/gi, "").replace(/First[-\s]time customer/gi, "").replace(/\s*\u2014\s*/g, ": "));
const splitLines = (text) => stripPriceTokens(text).split("\n").map((l) => l.replace(/^[\u2605\u26a0]\s*/, "").replace(/^\d+\.\s*/, "").trim()).filter(Boolean);

function visitDisplayTitle(visit, idx = 0) {
  const month = String(visit?.month || "").trim();
  if (month && month.toLowerCase() !== "any") return visit?.visit_type ? `${month} (${visit.visit_type})` : month;
  return String(visit?.visit_type || splitLines(visit?.primary)[0] || `Visit ${visit?.visit ?? idx + 1}`).replace(/\s*Protocol$/i, "").trim();
}

async function protocolFetch(path, signal) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error || `HTTP ${res.status}`);
  return res.json();
}

function labelProductsForCard({ isLawnTrack, mixPlan, visit }) {
  const raw = isLawnTrack
    ? (mixPlan?.items || []).map((i) => i?.product).filter(Boolean).map((p) => ({ name: p.name, epa: p.epaRegNumber, labelUrl: p.labelUrl, sdsUrl: p.sdsUrl }))
    : (visit?.fieldGuide?.mixRates || visit?.mixRates || []).filter((r) => r?.product).map((r) => ({ name: r.product, generic: r.generic, epa: r.epa, labelUrl: r.labelUrl, sdsUrl: r.sdsUrl }));
  const seen = new Set();
  return raw.filter((p) => { const k = String(p.name || "").trim().toLowerCase(); return k && !seen.has(k) && seen.add(k); });
}

function MixAmountDisplay({ row, activeSprayer, selectedGallons, onSwitchSprayer }) {
  const hasPerGallon = Number(row.perGallon?.amount) > 0 && Boolean(row.perGallon?.unit);
  if (!hasPerGallon) {
    return row.dose ? (
      <div className="py-1">
        <div className="text-[20px] font-bold leading-snug pg-heading" data-testid="glance-direct-dose">{row.dose}</div>
        <div className="pg-muted">Direct placement, no tank mix</div>
      </div>
    ) : null;
  }
  const rowSprayers = Array.isArray(row.sprayers) ? row.sprayers : [];
  if (activeSprayer && rowSprayers.includes(activeSprayer.key)) {
    const amount = formatMixAmount(row.perGallon.amount, row.perGallon.unit, row.perGallon.amountMax, selectedGallons);
    return (
      <div className="py-1">
        <div className="text-[28px] font-bold leading-tight tabular-nums pg-heading" data-testid="glance-mix-amount">{amount}</div>
        <div className="tabular-nums">in {selectedGallons} {selectedGallons === 1 ? "gallon" : "gallons"} of water</div>
      </div>
    );
  }
  const alts = SPRAYERS.filter((s) => rowSprayers.includes(s.key));
  return (
    <div className="space-y-2 py-1">
      <div className="pg-muted">Not mixed in {activeSprayer?.label || "selected sprayer"}.{alts.length ? ` Uses ${alts.map((s) => s.label).join(", ")}.` : ""}</div>
      {alts[0] && <button type="button" onClick={() => onSwitchSprayer(alts[0])} className="pg-btn-link px-3">Switch to {alts[0].label}</button>}
    </div>
  );
}

function MixProductCard({ row, activeSprayer, selectedGallons, onSwitchSprayer }) {
  return (
    <div className="pg-card p-3.5 space-y-1.5 text-[14px]">
      <div className="text-[16px] font-bold leading-snug pg-heading">
        {row.product}
        {row.generic && <span className="font-normal pg-muted">{formatGenericTag(row.generic)}</span>}
      </div>
      {row.condition && <div className="pg-muted">{row.condition}</div>}
      <MixAmountDisplay row={row} activeSprayer={activeSprayer} selectedGallons={selectedGallons} onSwitchSprayer={onSwitchSprayer} />
      {row.where && <div><strong className="font-bold">Where</strong> {row.where}</div>}
      {row.sprayVolume && <div><strong className="font-bold">Spray volume</strong> {row.sprayVolume}</div>}
      {row.spreader?.text && <div><strong className="font-bold">Spreader</strong> {row.spreader.text}</div>}
      {row.limit && <div><strong className="font-bold pg-danger-text">Most you may apply</strong> {row.limit}</div>}
      {row.note && <div className="pg-muted">{row.note}</div>}
    </div>
  );
}

function LawnConditionalPicker({ items, selectedIds, onToggle }) {
  const seen = new Set();
  const options = (items || []).filter((i) => { const id = i?.conditional && i?.product?.id ? String(i.product.id) : ""; return id && !seen.has(id) && seen.add(id); });
  if (!options.length) return null;
  return (
    <div className="pg-card p-3.5 space-y-2" role="group" aria-label="Optional lawn treatments">
      <div className="text-[14px] font-bold pg-heading">Optional and spot treatments</div>
      {options.map((item) => {
        const id = String(item.product.id);
        return (
          <label key={id} className="flex min-h-[48px] items-start gap-3 py-1 cursor-pointer text-[14px]">
            <input type="checkbox" checked={selectedIds.includes(id) || Boolean(item.selected)} onChange={() => onToggle(id)} aria-label={`Select ${item.product.name}`} className="pg-checkbox mt-1 h-5 w-5 shrink-0" />
            <ProductPhotoById productId={item.product.id} size={40} />
            <span><strong className="font-bold">{item.product.name}</strong>{item.raw && <span className="block pg-muted">{stripPriceTokens(item.raw)}</span>}</span>
          </label>
        );
      })}
    </div>
  );
}

function LawnSection({ selectedKey, selectedMonth, safetyRules, onPlanChange }) {
  const [equipmentOptions, setEquipmentOptions] = useState([]);
  const [equipmentSystemId, setEquipmentSystemId] = useState("");
  const [lawnSqft, setLawnSqft] = useState(10000);
  const [selectedConditionalIds, setSelectedConditionalIds] = useState([]);
  const [mixPlan, setMixPlan] = useState(null);
  const [mixLoading, setMixLoading] = useState(false);
  const [mixError, setMixError] = useState("");

  useEffect(() => { setSelectedConditionalIds([]); }, [selectedKey, selectedMonth]);

  useEffect(() => {
    const controller = new AbortController();
    protocolFetch("/admin/equipment-systems/calibrations", controller.signal)
      .then((d) => { if (!controller.signal.aborted) setEquipmentOptions(d.calibrations || []); })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  // The tank sheet and Full SOP must lose the last selection together, before paint.
  useLayoutEffect(() => {
    setMixPlan(null);
    onPlanChange(null);
    setMixError("");
    setMixLoading(true);
    const controller = new AbortController();
    const params = new URLSearchParams({ track: selectedKey, month: String(selectedMonth), lawnSqft: String(lawnSqft || 0) });
    if (equipmentSystemId) params.set("equipmentSystemId", equipmentSystemId);
    if (selectedConditionalIds.length) params.set("selectedConditionalProductIds", selectedConditionalIds.join(","));
    protocolFetch(`/admin/protocols/lawn-mix?${params.toString()}`, controller.signal)
      .then((d) => { if (!controller.signal.aborted) { setMixPlan(d); onPlanChange(d); } })
      .catch((err) => { if (!controller.signal.aborted) { setMixPlan(null); onPlanChange(null); setMixError(err?.message || "Could not load lawn mix plan."); } })
      .finally(() => { if (!controller.signal.aborted) setMixLoading(false); });
    return () => controller.abort();
  }, [selectedKey, selectedMonth, equipmentSystemId, lawnSqft, selectedConditionalIds, onPlanChange]);

  const toggleConditional = (id) => setSelectedConditionalIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const displayPlan = useMemo(() => (mixPlan ? { ...mixPlan, items: (mixPlan.items || []).map((i) => ({ ...i, raw: stripPriceTokens(i.raw) })) } : null), [mixPlan]);
  const coverage = tankCoverageLines(displayPlan?.equipment);
  const fallback = displayPlan?.equipment?.tankCoverageSqft ? `${Number(displayPlan.equipment.tankCoverageSqft).toLocaleString("en-US")} sq ft` : "Pick equipment";
  return (
    <div className="space-y-3">
      <div className="pg-card grid grid-cols-1 gap-3 sm:grid-cols-3 p-3.5">
        <label className="block space-y-1"><span className="block text-[14px] font-bold pg-heading">Equipment</span><select aria-label="Equipment" value={equipmentSystemId} onChange={(e) => setEquipmentSystemId(e.target.value)} className="pg-input px-3"><option value="">Auto-select sprayer</option>{equipmentOptions.map((r) => <option key={r.id} value={r.equipment_system_id}>{r.system_name} ({r.carrier_gal_per_1000} gal/1K)</option>)}</select></label>
        <label className="block space-y-1"><span className="block text-[14px] font-bold pg-heading">Treatment area (sq ft)</span><input type="number" min="0" step="500" aria-label="Treatment area" value={lawnSqft} onChange={(e) => setLawnSqft(e.target.value)} className="pg-input px-3 tabular-nums" /></label>
        <div className="pg-tile p-3"><div className="text-[14px] font-bold pg-muted">Tank coverage</div><div className="mt-1 text-[14px] tabular-nums">{coverage.length ? coverage.map((l) => <div key={l}>{l}</div>) : fallback}</div></div>
      </div>
      {!displayPlan && safetyRules.length > 0 && (
        <ul aria-label="Safety rules" className="pg-danger p-4 list-inside list-disc">
          {safetyRules.map((rule, i) => <li key={i}>{rule}</li>)}
        </ul>
      )}
      {mixError && <div role="alert" className="pg-danger p-3 font-bold pg-danger-text">{mixError}</div>}
      {displayPlan && <LawnConditionalPicker items={displayPlan.items} selectedIds={selectedConditionalIds} onToggle={toggleConditional} />}
      {mixLoading ? <div className="pg-card p-4 pg-muted">Loading</div> : (displayPlan && <ProtocolTankSheet plan={displayPlan} safetyRules={safetyRules} />)}
    </div>
  );
}

function ServiceGlanceBody({ visit, safetyRules, primaryLines }) {
  const [mixPick, setMixPick] = useState(null);
  const cardSprayers = useMemo(() => sprayersForMixRates(visit?.mixRates), [visit]);
  const activeSprayer = (mixPick && cardSprayers.find((s) => s.key === mixPick.sprayerKey)) || cardSprayers[0] || null;
  const gallonOptions = partTankOptions(activeSprayer);
  const selectedGallons = mixPick ? mixPick.gallons : (activeSprayer?.gallons || 1);
  const pickSprayer = (s) => setMixPick({ sprayerKey: s.key, gallons: s.gallons });
  const pickGallons = (gal) => activeSprayer && setMixPick({ sprayerKey: activeSprayer.key, gallons: gal });
  return (
    <>
      {safetyRules.length > 0 && (
        <section aria-label="Safety rules" className="pg-danger p-3.5 space-y-1.5">
          <div className="text-[14px] font-bold pg-danger-text">Safety</div>
          <ul className="m-0 list-disc pl-5 space-y-1">{safetyRules.map((r, i) => <li key={i}>{r}</li>)}</ul>
        </section>
      )}
      {cardSprayers.length > 0 && (
        <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.min(cardSprayers.length, 3)}, minmax(0, 1fr))` }} role="group" aria-label="Sprayer">
          {cardSprayers.map((s) => <button key={s.key} type="button" aria-pressed={activeSprayer?.key === s.key} onClick={() => pickSprayer(s)} className={BTN(activeSprayer?.key === s.key, true)}>{s.label}</button>)}
        </div>
      )}
      {gallonOptions.length > 0 && (
        <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.min(gallonOptions.length, 4)}, minmax(0, 1fr))` }} role="group" aria-label="Tank gallons">
          {gallonOptions.map((gal) => <button key={gal} type="button" aria-pressed={selectedGallons === gal} onClick={() => pickGallons(gal)} className={`${BTN(selectedGallons === gal, true)} tabular-nums`}>{gal} gal</button>)}
        </div>
      )}
      {visit.mixRates?.length > 0 && (
        <div className="space-y-2">{visit.mixRates.map((row, i) => <MixProductCard key={`${row.product}-${i}`} row={row} activeSprayer={activeSprayer} selectedGallons={selectedGallons} onSwitchSprayer={pickSprayer} />)}</div>
      )}
      {primaryLines.length > 0 && (
        <section aria-label="First steps" className="pg-card p-3.5">
          <ol className="m-0 list-decimal pl-5 space-y-1">{primaryLines.map((step, i) => <li key={i}>{step}</li>)}</ol>
        </section>
      )}
    </>
  );
}

function searchEntryMatches(cache, catalogItems, needle) {
  const words = needle.split(/\s+/);
  const matches = (text) => words.every((word) => text.toLowerCase().includes(word));
  const hits = [];
  for (const item of catalogItems) {
    const data = cache.get(item.key);
    const serviceLabel = programDisplayName(item.name, item.key);
    if (!data) {
      if (matches(serviceLabel)) hits.push({ key: item.key, serviceLabel, visitIdx: 0, monthNum: null, title: serviceLabel, hint: "" });
      continue;
    }
    (data.visits || []).forEach((visit, idx) => {
      const title = visitDisplayTitle(visit, idx);
      const products = (visit.mixRates || []).map((r) => [r.product, r.generic, r.where, r.dose, r.epa].filter(Boolean).join(" ")).join(" ");
      const blob = [serviceLabel, title, visit.visit_type, visit.month, visit.main_goal, stripPriceTokens(visit.primary), stripPriceTokens(visit.secondary), products, ...(data.safety_rules || [])].filter(Boolean).join(" ");
      if (!matches(blob)) return;
      const matched = (visit.mixRates || []).find((r) => matches(`${r.product || ""} ${r.generic || ""}`));
      hits.push({ key: item.key, serviceLabel, visitIdx: idx, monthNum: parseMonthNumber(visit.month), title, hint: matched?.product || "" });
    });
  }
  return hits.slice(0, 12);
}

// The search reads every protocol, so "no match" waits until all of them have loaded.
function SearchStatus({ search, found }) {
  if (search.failed) return (
    <div role="alert" className="pg-tile p-3">
      <p>Some protocols did not load, so results may be missing.</p>
      <button type="button" onClick={search.retry} className="pg-btn mt-2 px-3">Retry</button>
    </div>
  );
  if (!search.complete) return <div role="status" className="pg-tile p-3 pg-muted">Searching…</div>;
  return found ? null : <div className="pg-tile p-3 pg-muted">No matching protocol cards.</div>;
}

function SearchBox({ admin, query, onChange, hits, dismissed, search, showResults = true, onPick }) {
  return (
    <div>
      <SearchInput id="protocol-glance-search" aria-label={admin ? "Search" : "Search protocols"}
        value={query} onChange={(e) => onChange(e.target.value)} />
      {showResults && query.trim() && !dismissed && (
        <div className="mt-2 space-y-1.5" role="region" aria-label="Protocol search results">
          {hits.map((hit, i) => (
            <button key={`${hit.key}-${hit.visitIdx}-${i}`} type="button" onClick={() => onPick(hit)} className="pg-btn flex w-full flex-col items-start justify-center px-3 py-2 text-left">
              <span className="font-bold">{hit.title}</span>
              <span className="pg-muted font-normal">{hit.serviceLabel}{hit.hint ? `: ${hit.hint}` : ""}</span>
            </button>
          ))}
          <SearchStatus search={search} found={hits.length > 0} />
        </div>
      )}
    </div>
  );
}

function VisitPickers({ isMonthly, visits, selectedMonth, selectedVisitIdx, onSelectMonth, onSelectVisit }) {
  if (isMonthly) {
    return (
      <div className="grid grid-cols-4 gap-1 sm:grid-cols-6 md:grid-cols-12" role="group" aria-label="Treatment month">
        {MONTH_NAMES.map((abbr, i) => <button key={abbr} type="button" aria-pressed={selectedMonth === i + 1} onClick={() => onSelectMonth(i + 1)} className={BTN(selectedMonth === i + 1)}>{abbr}</button>)}
      </div>
    );
  }
  if (visits.length <= 1) return null;
  return (
    <div className="flex flex-nowrap gap-1.5 overflow-x-auto pb-1 md:flex-wrap md:overflow-visible" role="group" aria-label="Visit type">
      {visits.map((v, i) => <button key={v.visit ?? i} type="button" aria-pressed={i === selectedVisitIdx} onClick={() => onSelectVisit(i)} className={`${BTN(i === selectedVisitIdx)} whitespace-nowrap text-left`}>{visitDisplayTitle(v, i)}</button>)}
    </div>
  );
}

function findVisitIndex(visits, targetVisit, targetVisitIdx) {
  if (Number.isInteger(targetVisitIdx) && targetVisitIdx >= 0 && targetVisitIdx < visits.length) return targetVisitIdx;
  const idx = targetVisit != null && targetVisit !== "" ? visits.findIndex((v) => String(v.visit) === String(targetVisit)) : -1;
  return idx >= 0 ? idx : 0;
}

function resolveSelectionFromTarget(data, isLawn, opts) {
  const visits = Array.isArray(data?.visits) ? data.visits : [];
  if (isLawn || data?.fieldGuideEnabled) {
    const match = opts.targetVisit != null ? visits.find((v) => String(v.visit) === String(opts.targetVisit)) : null;
    return { month: parseMonthNumber(opts.targetMonth) || parseMonthNumber(match?.month) || currentEtMonth() };
  }
  return { visitIdx: findVisitIndex(visits, opts.targetVisit, opts.targetVisitIdx) };
}

function useSearchPrefetch(programs, query, catalogItems, cacheRef, setProgramCache, catalogReload) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const reloadKey = `${catalogReload}:${attempt}`;
  const prefetchedRef = useRef(null);
  useEffect(() => {
    if (!programs || !query.trim() || prefetchedRef.current === reloadKey) return;
    prefetchedRef.current = reloadKey;
    const missing = catalogItems.filter((item) => !cacheRef.current.has(item.key));
    if (!missing.length) return;
    setFailed(false);
    Promise.allSettled(missing.map(async (item) => {
      const payload = await protocolFetch(`/admin/protocols/programs?${item.isLawn ? "track" : "program"}=${encodeURIComponent(item.key)}`);
      return [item.key, payload.track || payload.program];
    })).then((results) => {
      const entries = results.filter((r) => r.status === "fulfilled" && r.value[1]).map((r) => r.value);
      // A directly selected program may have finished while this search was pending.
      if (entries.length) setProgramCache((prev) => new Map([...entries, ...prev]));
      setFailed(entries.length < missing.length);
    });
  }, [programs, query, catalogItems, cacheRef, setProgramCache, reloadKey]);
  const complete = catalogItems.every((item) => cacheRef.current.has(item.key));
  return { complete, failed: failed && !complete, retry: () => setAttempt((n) => n + 1) };
}

function useProtocolCatalog({ initialProgram, initialVisit, initialMonth, query }) {
  const [programs, setPrograms] = useState(null);
  const [catalogError, setCatalogError] = useState("");
  const [catalogReload, setCatalogReload] = useState(0);
  const [selectedKey, setSelectedKey] = useState(null);
  const [programCache, setProgramCache] = useState(() => new Map());
  const [programError, setProgramError] = useState("");
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [loadingProgram, setLoadingProgram] = useState(false);
  const [selectedVisitIdx, setSelectedVisitIdx] = useState(0);
  const [selectedMonth, setSelectedMonth] = useState(() => parseMonthNumber(initialMonth) || currentEtMonth());
  const cacheRef = useRef(programCache);
  cacheRef.current = programCache;
  const reqRef = useRef(0);

  const catalogItems = useMemo(() => [
    ...(programs?.lawn?.tracks || []).filter((t) => t.key === "st_augustine").map((t) => ({ ...t, isLawn: true })),
    ...(programs?.programs || []).map((p) => ({ ...p, isLawn: false })),
  ], [programs]);
  const lawnKeySet = useMemo(() => new Set(catalogItems.filter((i) => i.isLawn).map((i) => i.key)), [catalogItems]);

  const loadProgramKey = useCallback(async (key, opts = {}) => {
    const reqId = ++reqRef.current;
    const lawn = opts.isLawn ?? lawnKeySet.has(key);
    setSelectedKey(key);
    setProgramError("");
    const apply = (data) => {
      const pick = resolveSelectionFromTarget(data, lawn, opts);
      if (pick.month != null) setSelectedMonth(pick.month);
      if (pick.visitIdx != null) setSelectedVisitIdx(pick.visitIdx);
    };
    const cached = cacheRef.current.get(key);
    if (cached) { setLoadingProgram(false); apply(cached); return; }
    setLoadingProgram(true);
    try {
      const payload = await protocolFetch(`/admin/protocols/programs?${lawn ? "track" : "program"}=${encodeURIComponent(key)}`);
      if (reqId !== reqRef.current) return;
      const data = payload.track || payload.program;
      setProgramCache((prev) => new Map(prev).set(key, data));
      apply(data);
    } catch (err) {
      if (reqId === reqRef.current) setProgramError(err?.message || "Could not load protocol.");
    } finally {
      if (reqId === reqRef.current) setLoadingProgram(false);
    }
  }, [lawnKeySet]);

  useEffect(() => {
    const controller = new AbortController();
    setLoadingCatalog(true);
    setCatalogError("");
    protocolFetch("/admin/protocols/programs", controller.signal)
      .then((d) => { if (!controller.signal.aborted) { setPrograms(d); setLoadingCatalog(false); } })
      .catch((err) => { if (!controller.signal.aborted) { setCatalogError(err?.message || "Could not load protocols."); setLoadingCatalog(false); } });
    return () => controller.abort();
  }, [catalogReload]);

  useEffect(() => {
    if (!programs) return;
    const keys = catalogItems.map((i) => i.key);
    const wanted = initialProgram && keys.includes(initialProgram) ? initialProgram : (keys.includes("pest") ? "pest" : keys[0]);
    if (wanted) loadProgramKey(wanted, { isLawn: lawnKeySet.has(wanted), targetVisit: initialVisit, targetMonth: initialMonth });
  }, [programs, catalogItems, lawnKeySet, initialProgram, initialVisit, initialMonth, loadProgramKey]);

  const search = useSearchPrefetch(programs, query, catalogItems, cacheRef, setProgramCache, catalogReload);
  return {
    catalogItems, lawnKeySet, selectedKey, programCache, catalogError, programError, search,
    loadingCatalog, loadingProgram, selectedVisitIdx, setSelectedVisitIdx, selectedMonth, setSelectedMonth,
    loadProgramKey, retryCatalog: () => setCatalogReload((n) => n + 1),
  };
}

function CardContent({ selectedKey, trackData, isLawnTrack, selectedMonth, currentVisit, safetyRules, primaryLines, cardId, onPlanChange }) {
  if (isLawnTrack) return <LawnSection selectedKey={selectedKey} selectedMonth={selectedMonth} safetyRules={safetyRules} onPlanChange={onPlanChange} />;
  if (trackData.fieldGuideEnabled) {
    return <div className="pg-card p-3.5 sm:p-4">{currentVisit?.fieldGuide ? <TreeShrubFieldGuide key={currentVisit.month} guide={currentVisit.fieldGuide} safetyRules={safetyRules} /> : <div className="pg-muted">No visit mapped to {MONTH_NAMES[selectedMonth - 1]}.</div>}</div>;
  }
  if (!currentVisit) return <div className="pg-card p-4 pg-muted">No visit available for this protocol.</div>;
  return <ServiceGlanceBody key={cardId} visit={currentVisit} safetyRules={safetyRules} primaryLines={primaryLines} />;
}

const safetyRulesFor = (trackData, isLawnTrack, selectedKey) => (trackData.safety_rules?.length ? trackData.safety_rules : (isLawnTrack && selectedKey === "st_augustine" ? ST_AUG_FALLBACK_RULES : []));

function GlanceCardFrame({ selectedKey, trackData, isLawnTrack, selectedMonth, selectedVisitIdx, onSelectMonth, onSelectVisit }) {
  const [mixPlan, setMixPlan] = useState(null);
  const [sopOpen, setSopOpen] = useState(false);
  const [sopInField, setSopInField] = useState(false);
  const isMonthly = isLawnTrack || Boolean(trackData.fieldGuideEnabled);
  const visits = useMemo(() => (Array.isArray(trackData.visits) ? trackData.visits : []), [trackData]);
  const currentVisit = isMonthly ? visits.find((v) => v.month === MONTH_NAMES[selectedMonth - 1]) || null : visits[selectedVisitIdx] || visits[0] || null;
  const safetyRules = safetyRulesFor(trackData, isLawnTrack, selectedKey);
  const serviceName = programDisplayName(trackData.name, selectedKey);
  const visitTitle = currentVisit ? visitDisplayTitle(currentVisit, selectedVisitIdx) : serviceName;
  const primaryLines = useMemo(() => splitLines(currentVisit?.primary), [currentVisit]);
  const secondaryLines = useMemo(() => splitLines(currentVisit?.secondary), [currentVisit]);
  const labelProducts = useMemo(() => labelProductsForCard({ isLawnTrack, mixPlan, visit: currentVisit }), [isLawnTrack, mixPlan, currentVisit]);
  const cardId = `${selectedKey}:${isMonthly ? selectedMonth : selectedVisitIdx}:${currentVisit?.visit ?? ""}`;
  return (
    <>
      <VisitPickers isMonthly={isMonthly} visits={visits} selectedMonth={selectedMonth} selectedVisitIdx={selectedVisitIdx} onSelectMonth={onSelectMonth} onSelectVisit={onSelectVisit} />
      <article aria-label={`${visitTitle} protocol card`} className="pg-frame p-3.5 sm:p-4 space-y-3">
        <header>
          <h2 className="m-0 text-[20px] font-bold leading-snug pg-heading">{visitTitle}</h2>
          <div className="text-[14px] pg-muted">{serviceName}</div>
        </header>
        <CardContent selectedKey={selectedKey} trackData={trackData} isLawnTrack={isLawnTrack} selectedMonth={selectedMonth} currentVisit={currentVisit} safetyRules={safetyRules} primaryLines={primaryLines} cardId={cardId} onPlanChange={setMixPlan} />
        <Button variant="primary" density="comfortable" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); setSopInField(Boolean(e.currentTarget.closest(".tech-field"))); setSopOpen(true); }} className="w-full min-h-12">Full SOP</Button>
      </article>
      <ProtocolSopSheet open={sopOpen} onClose={() => setSopOpen(false)} inField={sopInField} serviceName={serviceName} visitTitle={visitTitle} safetyRules={safetyRules} primaryLines={primaryLines} secondaryLines={secondaryLines} mainGoal={stripPriceTokens(currentVisit?.main_goal)} visitNotes={stripLegacyNotes(currentVisit?.notes)} programNotes={(trackData.notes || []).map(stripPriceTokens).filter(Boolean)} labelProducts={labelProducts} />
    </>
  );
}

function resolveDeepLink({ searchParams, initialProgram, initialVisit, initialMonth }) {
  if (!searchParams) return { initialProgram, initialVisit, initialMonth };
  const rawVisit = searchParams.get("visit") || "";
  return {
    initialProgram: initialProgram ?? (searchParams.get("program") || null),
    initialVisit: initialVisit ?? (searchParams.get("card") || (/^\d+$/.test(rawVisit) ? rawVisit : null)),
    initialMonth: initialMonth ?? (searchParams.get("month") || null),
  };
}

function CatalogBody({ state, trackData }) {
  if (state.loadingCatalog) return <div className="p-6 text-[14px] pg-muted">Loading</div>;
  if (state.catalogError) {
    return (
      <div role="alert" className="pg-danger p-4 space-y-3 text-[14px]">
        <div className="font-bold pg-danger-text">Could not load protocols: {state.catalogError}</div>
        <Button variant="primary" density="comfortable" onClick={state.retryCatalog} className="w-full min-h-12">Retry</Button>
      </div>
    );
  }
  return (
    <>
      <div className="flex flex-nowrap gap-1.5 overflow-x-auto pb-1 md:flex-wrap md:overflow-visible" role="group" aria-label="Services">
        {state.catalogItems.map((item) => <button key={item.key} type="button" aria-pressed={item.key === state.selectedKey} onClick={() => state.loadProgramKey(item.key, { isLawn: item.isLawn })} className={`${BTN(item.key === state.selectedKey)} whitespace-nowrap`}>{programDisplayName(item.name, item.key)}</button>)}
      </div>
      {state.programError && <div role="alert" className="pg-danger p-3 font-bold pg-danger-text">Could not load protocol: {state.programError}</div>}
      {state.loadingProgram && <div className="pg-tile p-4 pg-muted">Loading</div>}
      {!state.loadingProgram && trackData && <GlanceCardFrame selectedKey={state.selectedKey} trackData={trackData} isLawnTrack={state.lawnKeySet.has(state.selectedKey)} selectedMonth={state.selectedMonth} selectedVisitIdx={state.selectedVisitIdx} onSelectMonth={state.setSelectedMonth} onSelectVisit={state.setSelectedVisitIdx} />}
    </>
  );
}

// Saved program/card links keep the full calculator and visit picker.
export default function ProtocolGlancePanel(props) {
  const params = props.searchParams;
  if (!params || (params.has("program") && !params.has("serviceKey") && !params.has("serviceId"))) {
    return <><ProgramReference {...props} />{props.children}</>;
  }
  // A new link starts the list over. The view is a filter on it and an open tool lies over it: neither is a new link.
  const link = new URLSearchParams([...params].filter(([key]) => !["view", "tool"].includes(key))).toString();
  // The field reference page names no view, and still lists its services the older way.
  return props.view ? <SopLibrary key={link} {...props} /> : <ProtocolIntelligenceBar key={link} {...props} />;
}

function ProgramReference({ searchParams = null, initialProgram = null, initialVisit = null, initialMonth = null, query: controlledQuery, onQueryChange = null }) {
  const [internalQuery, setInternalQuery] = useState("");
  const [searchDismissed, setSearchDismissed] = useState(false);
  const query = controlledQuery !== undefined ? controlledQuery : internalQuery;
  const updateQuery = (next) => { setSearchDismissed(false); if (onQueryChange) onQueryChange(next); else setInternalQuery(next); };
  const deepLink = resolveDeepLink({ searchParams, initialProgram, initialVisit, initialMonth });
  const state = useProtocolCatalog({ ...deepLink, query });
  const trackData = state.selectedKey ? state.programCache.get(state.selectedKey) : null;
  const searchHits = useMemo(() => (query.trim() && !searchDismissed ? searchEntryMatches(state.programCache, state.catalogItems, query.trim().toLowerCase()) : []), [query, searchDismissed, state.programCache, state.catalogItems]);
  return (
    <div className="protocol-glance-root space-y-4 text-[14px]">
      <SearchBox admin={Boolean(searchParams)} query={query} onChange={updateQuery} hits={searchHits} dismissed={searchDismissed} search={state.search} showResults={!state.loadingCatalog && !state.catalogError} onPick={(hit) => { setSearchDismissed(true); state.loadProgramKey(hit.key, { isLawn: state.lawnKeySet.has(hit.key), targetVisitIdx: hit.monthNum ? null : hit.visitIdx, targetMonth: hit.monthNum }); }} />
      <CatalogBody state={state} trackData={trackData} />
    </div>
  );
}
