// admin-ui-standard: v1
import { Button, SearchInput } from "../ui";
import React, { useEffect, useState } from "react";
import { ArrowDownToLine } from "lucide-react";
import { adminFetch } from "../../lib/adminFetch";
import { DICTATED_EVENT } from "../../lib/dictationInsert";
import { productLabelLink } from "../../lib/product-label";
import { etDateString } from "../../lib/timezone";
import { productSearch, namedProduct, matchingProducts } from "./fieldProductSearch";
import ServiceSopSheet from "./ServiceSopSheet";

const API = "/admin/protocols/programs?";
const topics = ["Mix rate", "This month", "Safety", "Label"];
const groups = { pest_control: "Pest Control", mosquito: "Mosquito", lawn_care: "Lawn Care", tree_shrub: "Tree & Shrub", rodent: "Rodent", termite: "Termite", inspection: "Inspections", specialty: "Specialty", other: "Other" };
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const active = pressed => "pg-btn px-2 " + (pressed ? "pg-btn-active" : "");
const initialMonth = raw => months.find(m => m.toLowerCase() === raw?.slice(0, 3).toLowerCase())
  || months[Number(raw) - 1] || months[Number(etDateString().slice(5, 7)) - 1];

function topicFor(text) {
  if (/\b(label|sds|msds|epa|sheet)\b/i.test(text)) return "Label";
  if (/\b(safe\w*|ppe|warn\w*|wind|rain|re-?entry|risk|pets?|limit\w*)\b/i.test(text)) return "Safety";
  if (/\b(mix\w*|rate\w*|dos\w*|gallons?|gal|spreader|tank|how much)\b/i.test(text)) return "Mix rate";
  if (/\b(month|season\w*|visit|steps?|today|when|timing)\b/i.test(text)) return "This month";
  return "";
}

function useLibraryData(params) {
  const [result, setResult] = useState({});
  useEffect(() => {
    if (!params) { setResult({}); return; }
    const controller = new AbortController();
    const { signal } = controller;
    adminFetch(API + params, { signal }).then(res => {
      if (!res.ok) throw new Error();
      return res.json();
    }).then(data => { if (!signal.aborted) setResult({ params, data }); })
      .catch(() => { if (!signal.aborted) setResult({ params, error: true }); });
    return () => controller.abort();
  }, [params]);
  return params && result.params === params ? result : {};
}

async function downloadServicePdf(params) {
  const res = await adminFetch(API + params + "&pdf=1");
  const filename = res.headers.get("Content-Disposition")?.match(/filename="([^"]+\.pdf)"/i)?.[1];
  if (!res.ok || !filename || !res.headers.get("Content-Type")?.startsWith("application/pdf")) throw new Error();
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

const linkStyle = "pg-link inline-flex items-center min-h-[44px] font-bold underline px-1";
function LabelSections({ product }) {
  if (!product.labelUrl || !product.sections?.length) return null;
  return <div className="flex flex-wrap items-center gap-x-3">
    {product.sections.map(({ title, page }) => <a key={page} className={linkStyle} target="_blank" rel="noopener noreferrer"
      href={product.labelUrl + "#page=" + page}>{title} · p. {page}</a>)}
  </div>;
}

const partTitle = { heading: "Table heading", instructions: "Instructions", restriction: "Restriction" };

function RatePassage({ direction }) {
  const parts = direction.context || [];
  const ordered = [...parts.filter(c => c.kind === "heading"), direction, ...parts.filter(c => c.kind !== "heading")];
  return <div className="mt-2">
    {ordered.map((part, i) => <div key={i}>
      <p className="whitespace-pre-line break-words">{part.quote}</p>
      <a className={linkStyle} target="_blank" rel="noopener noreferrer" href={part.url}>
        {partTitle[part.kind] || "Label"} · Page {part.page}
      </a>
    </div>)}
  </div>;
}

// A service lists products. That association alone does not verify which
// pest, site or method applies, even for a product with one reviewed use.
function RateUses({ product, uses, direct, selected, select }) {
  if (!uses?.length) return <p>{product.noMatch ? "No reviewed match for that use." : "Rate not verified."} Check the label.</p>;
  return <div className="mt-2 space-y-2">
    {product.noMatch ? <p>No reviewed match for those words. Choose a use only if it matches the job. If none does, check the label.</p> :
      !direct && <p>Choose the label use that matches the job.</p>}
    {uses.map((d, index) => {
      const title = [d.useSite, d.targets, d.method].filter(Boolean).join(" · ");
      const open = selected === d;
      return <div key={index}>
        {direct ? <strong>{title}</strong> :
          <button type="button" aria-expanded={open} className={active(open) + " w-full text-left py-2 break-words"}
            onClick={() => select(open ? null : d)}>{title}</button>}
        {(direct || open) && <RatePassage direction={d} />}
      </div>;
    })}
  </div>;
}

function Sources({ products, rates, reference }) {
  const [selected, select] = useState(null);
  // A label row can name a pest more exactly than the question, as "Ants (excluding
  // Pharaoh)" does for "ants". When nothing matches, offer the uses by title only.
  const matches = products.flatMap(p => p.directions || []).length;
  if (!products.length) return <p>See the booked job for product details.</p>;
  return products.map((p, i) => {
    const label = productLabelLink({ labelUrl: p.labelUrl, epaRegNumber: p.epa });
    return <div key={i} className="pg-tile p-3">
      {!reference && <strong>{p.product}</strong>}
      <span>{[p.formulation, p.epa && p.epa !== "N/A" && "EPA " + p.epa].filter(Boolean).map((v, j) => <React.Fragment key={j}>{(!reference || j > 0) && " · "}{v}</React.Fragment>)}</span>
      {!rates && <LabelSections product={p} />}
      {p.documentNote && <p>{p.documentNote}</p>}
      {rates && <RateUses product={p} uses={matches ? p.directions : p.uses} direct={matches === 1 && p.qualified} selected={selected} select={select} />}
      <div className="flex flex-wrap items-center gap-x-4">
        {label ? <a className={linkStyle} target="_blank" rel="noopener noreferrer" href={label.href}>{p.archived ? "Archived label" : label.text}</a> : <span>Label unavailable</span>}
        {p.sdsUrl ? <a className={linkStyle} target="_blank" rel="noopener noreferrer" href={p.sdsUrl}>Safety sheet</a> : <span>SDS unavailable</span>}
      </div>
    </div>;
  });
}

// Keep fertilizer grades and exact catalog names. Never show a numeric
// application instruction from free text as a verified label direction.
function monthlyHighlights(data) {
  const items = [data.mainGoal, ...data.primaryLines].filter(Boolean);
  return items.flatMap(line => {
    if (!/\d/.test(line)) return [line];
    if (!data.service?.isLawn) return [];
    const name = line.split(" — ")[0];
    if (data.products.some(p => p.product === name)) return [name];
    const withoutGrades = line.replace(/\b\d{1,2}-\d{1,2}-\d{1,2}\b/g, "");
    return /\d/.test(withoutGrades) ? [] : [line];
  });
}

function QuickAnswer({ topic, detail, question, reference }) {
  if (!topic) return null;
  if (detail.error) return <p role="alert">Could not load the reference.</p>;
  const data = detail.data;
  if (!data) return <p role="status">Checking…</p>;
  if (!data.available) return <p role="alert">No matching SOP for this visit.</p>;
  if (topic === "Checklist") return <section aria-label="Field checklist" className="pg-tile p-3 space-y-2">
    {[...data.safetyRules, ...data.primaryLines, ...data.secondaryLines].map((line, i) => <p key={i}>{line}</p>)}
  </section>;
  const month = topic === "This month";
  const text = month ? monthlyHighlights(data).slice(0, 3) : data.safetyRules;
  return <section aria-label={topic} aria-live="polite" className="space-y-2">
    {!reference && (month || topic === "Safety") ?
      <div className="pg-tile p-3 space-y-2">
        {text.length ? text.map((line, i) => <p key={i}>{line}</p>) : <p>{month ? "Open the SOP for this visit." : "Check the product label and safety sheet."}</p>}
        {month && text.length > 0 && <p className="pg-muted">Check the booked job for conditions and amounts.</p>}
      </div> : <Sources key={topic} products={matchingProducts(data.products, question)} rates={topic === "Mix rate"} reference={reference} />}
  </section>;
}

function ProductChoices({ products, pick }) {
  if (!products.length) return null;
  return <section aria-label="Product matches" className="space-y-1">
    <h2 className="pg-heading font-bold">Products</h2>
    {products.slice(0, 6).map(p => <button key={p.id} type="button" className={active(false) + " w-full text-left py-2"}
      onClick={() => pick(p)}>{[p.product, p.formulation, p.epa !== "N/A" && p.epa, p.archived && "Archived"].filter(Boolean).join(" · ")}</button>)}
    {products.length > 6 && <p className="pg-muted">Type more to narrow results.</p>}
  </section>;
}

function AnswerTopics({ options, topic, choose }) {
  return <div className="u-scroll-strip flex gap-1.5 overflow-x-auto" role="group" aria-label="Quick answers">
    {options.map(t => <button key={t} className={active(topic === t)} aria-pressed={topic === t} onClick={() => choose(t)}>{t}</button>)}
  </div>;
}

function ServiceAnswer({ selected, detail, topic, choose, question }) {
  if (selected.checklist) return <QuickAnswer topic="Checklist" detail={detail} />;
  if (selected.available) return <>
    <AnswerTopics options={topics} {...{ topic, choose }} />
    <QuickAnswer {...{ topic, detail, question }} />
  </>;
  if (selected.isLawn) return <p>Select a grass type.</p>;
  return <p>{selected.serviceKey === "general_appointment" ? "Choose the booked service for its SOP." : "SOP unavailable."}</p>;
}

function Answers({ catalog, selected, selection, detail, topic, retry, choose, question, reference }) {
  return <>
    {catalog.error ? <div role="alert">Could not load protocols. <Button variant="primary" density="comfortable" className="min-h-12 w-full" onClick={retry}>Retry</Button></div> :
      !catalog.data ? <p>Loading services…</p> : selection && !selected ? <p role="alert">Service unavailable.</p> : null}
    {reference ? <section className="space-y-2">
      <h2 className="text-[20px] font-bold pg-heading">{reference.product}</h2>
      <p className="pg-muted">Product reference · Check the booked job before use.</p>
      <AnswerTopics options={["Label", "Mix rate"]} {...{ topic, choose }} />
      <QuickAnswer {...{ detail, topic, question, reference }} />
    </section> : selected && <section className="space-y-2">
      <h2 className="text-[20px] font-bold pg-heading">{selected.name}</h2>
      {detail.data?.available && <div className="pg-muted">
        {[detail.data.grass, detail.data.service?.month, detail.data.service?.visitTitle !== selected.name && detail.data.service?.visitTitle].filter(Boolean).join(" · ")}
      </div>}
      <ServiceAnswer {...{ selected, detail, topic, choose, question }} />
    </section>}
  </>;
}

function Filters({ catalog, grass, chooseGrass, children }) {
  return (
    <div className="flex flex-wrap gap-2 items-center">
      <h2 className="text-[20px] font-bold pg-heading mr-auto">Service SOPs</h2>
      {catalog.data?.grassTracks?.length > 0 && <select aria-label="Grass type" value={grass} className="pg-input px-2" style={{ width: "auto" }} onChange={e => { chooseGrass(e.target.value); }}>
        <option value="">Grass type</option>
        {catalog.data.grassTracks.map(t => <option key={t.key} value={t.key}>{t.name}</option>)}
      </select>}
      {children}
    </div>
  );
}

function serviceSearch(services, query) {
  const needle = query.trim().toLowerCase();
  const matches = services.filter(s => (s.name + " " + (groups[s.category] || "")).toLowerCase().includes(needle));
  const visible = needle && (matches.length || !topicFor(needle)) ? matches : services;
  return { needle, matches, visible };
}

function useFieldLibrary({ month, grass, stage, selection, productId, onCatalogKeys }) {
  const [reload, setReload] = useState(0);
  const filters = new URLSearchParams({ month, grass, reload });
  const catalog = useLibraryData("services=1&includeProducts=1&" + filters);
  const services = catalog.data?.services || [];
  const products = [...(catalog.data?.products || []), ...(catalog.data?.references || [])];
  const reference = products.find(p => p.id === productId);
  const selected = services.find(s => s.id === selection || s.serviceKey === selection);
  const params = s => new URLSearchParams({ serviceId: s.id, month, grass, ...(s === selected && stage ? { visit: stage } : {}) }).toString();
  const target = reference ? "productId=" + reference.id : selected?.available ? params(selected) : "";
  const response = useLibraryData(reference?.documentOnly ? "" : target && target + "&reload=" + reload);
  const detail = reference?.documentOnly ? { data: { available: true, products: [reference] } } : response;
  useEffect(() => {
    if (catalog.data?.services) onCatalogKeys?.([...new Set(catalog.data.services.map(s => s.programKey).filter(Boolean))]);
  }, [catalog.data, onCatalogKeys]);
  useEffect(() => {
    const refresh = () => setReload(n => n + 1);
    window.addEventListener("online", refresh);
    return () => window.removeEventListener("online", refresh);
  }, []);
  return { catalog, services, products, reference, selected, detail, params, retry: () => setReload(n => n + 1) };
}

const DOWNLOAD_ERROR = "Could not download this file. Try again.";

// Same request as the PDF without pdf=1, so the screen and the file carry one revision.
function SopViewer({ service, query, inField, busy, download, onClose, setPageMessage }) {
  const [reload, setReload] = useState(0);
  const [message, setMessage] = useState("");
  const detail = useLibraryData(query + "&reload=" + reload);
  const retry = () => setReload(n => n + 1);
  useEffect(() => {
    if (!detail.error) return undefined;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [detail.error]);
  // The page shows it too, for a download that fails after this sheet closes.
  const report = text => { setMessage(text); setPageMessage(text); };
  return <ServiceSopSheet {...{ service, inField, detail, retry, onClose, message }} saving={busy === service.id} busy={!!busy}
    onDownload={() => download(service, query, report)} />;
}

function ServiceRow({ s, selected, pick, busy, onView, onDownload }) {
  const kind = s.checklist ? " checklist" : " SOP";
  return <div className="flex items-stretch gap-2">
    <button className={active(selected === s) + " flex-1 min-w-0 text-left py-2"} aria-pressed={selected === s} onClick={() => pick(s)}>{s.name}</button>
    {s.available ? <>
      <Button variant="primary" density="comfortable" data-view-sop={s.id} aria-label={"View " + s.name + kind} onClick={onView} className="min-h-12 px-3 shrink-0">View</Button>
      <Button variant="primary" density="comfortable" aria-label={"Download " + s.name + kind} disabled={!!busy} onClick={onDownload} className="min-h-12 gap-1 px-2 w-28 shrink-0">
        {busy === s.id ? "Saving…" : s.checklist ? "Checklist" : "Download"}<ArrowDownToLine className="shrink-0" size={16} aria-hidden />
      </Button>
    </> : <span className="pg-muted inline-flex items-center justify-center text-center w-28 shrink-0">{s.isLawn ? "Select a grass type first" : "Unavailable"}</span>}
  </div>;
}

function ServiceDownloads({ visible, selected, pick, params, setMessage }) {
  const [busy, setBusy] = useState("");
  const [viewing, setViewing] = useState(null);
  const list = React.useRef(null);
  const lastViewed = React.useRef("");
  // Safari does not focus a tapped button, and a reconnect redraws the rows, so
  // return focus to the row's current View button instead of the remembered one.
  useEffect(() => {
    if (viewing) { lastViewed.current = viewing.service.id; return; }
    list.current?.querySelector(`[data-view-sop="${lastViewed.current}"]`)?.focus({ preventScroll: true });
  }, [viewing]);
  async function download(s, query, report) {
    setBusy(s.id); report("");
    try { await downloadServicePdf(query); }
    catch { report(DOWNLOAD_ERROR); }
    finally { setBusy(""); }
  }
  return <div ref={list} className="grid grid-cols-1 lg:grid-cols-2 gap-2">
    {visible.map(s => <ServiceRow key={s.id} {...{ s, selected, pick, busy }} onDownload={() => download(s, params(s), setMessage)}
      onView={e => setViewing({ service: s, query: params(s), inField: Boolean(e.currentTarget.closest(".tech-field")) })} />)}
    {viewing && <SopViewer {...viewing} {...{ busy, download }} setPageMessage={setMessage} onClose={() => setViewing(null)} />}
  </div>;
}

// Hands the box's text to `ask` when the shared in-field mic has put words in it.
function useDictatedForm(ask) {
  const [form, setForm] = useState(null);
  const latest = React.useRef(ask);
  latest.current = ask;
  useEffect(() => {
    if (!form) return undefined;
    const onDictated = event => latest.current(event.target.value);
    form.addEventListener(DICTATED_EVENT, onDictated);
    return () => form.removeEventListener(DICTATED_EVENT, onDictated);
  }, [form]);
  return setForm;
}

// Inventory's ?category= link opens with that category already searched.
export default function ProtocolIntelligenceBar({ searchParams, query: sharedQuery, onQueryChange, onCatalogKeys }) {
  const [text, setText] = useState(groups[searchParams.get("category")] || "");
  const query = sharedQuery ?? text;
  const change = onQueryChange || setText;
  const [month] = useState(() => initialMonth(searchParams.get("month")));
  const [grass, setGrass] = useState("");
  const [selection, setSelection] = useState(searchParams.get("serviceId") || searchParams.get("serviceKey") || "");
  const [stage, setStage] = useState(searchParams.get("card") || "");
  const [productId, setProductId] = useState("");
  const [answer, setAnswer] = useState({});
  const { topic, question } = answer;
  function reset() { setProductId(""); setAnswer({}); setMessage(""); change(""); }
  const [message, setMessage] = useState("");
  const { catalog, services, products, reference, selected, detail, params, retry } =
    useFieldLibrary({ month, grass, stage, selection, productId, onCatalogKeys });
  const choices = productSearch(products, query);
  const { visible } = serviceSearch(services, query);
  const top = React.useRef(null);
  function pick(s) {
    top.current?.scrollIntoView?.({ block: "start" });
    setSelection(s.id);
    if (s !== selected) setStage("");
    reset();
  }
  function openProduct(p, asked = query) {
    setSelection(""); setStage(""); setProductId(p.id);
    const exact = namedProduct([p], asked);
    setAnswer({ topic: exact && topicFor(asked) === "Mix rate" ? "Mix rate" : "Label", question: p.choiceQuestion ?? asked });
    setMessage(""); change("");
  }
  // Runs on the keyboard's Go key and as soon as dictated words arrive; there is no Search button (owner 2026-12-21).
  function ask(asked) {
    const kind = topicFor(asked);
    const found = productSearch(products, asked);
    const exact = namedProduct(found, asked);
    const { needle, matches } = serviceSearch(services, asked);
    if (needle && matches.length === 1) pick(matches[0]);
    else if (exact && selected) setMessage("Select the product to leave this service.");
    else if (exact) openProduct(exact, asked);
    else if (found.length) setMessage("Choose the exact product.");
    else if (!matches.length && kind && (reference || selected?.available)) {
      top.current.scrollIntoView?.({ block: "start" });
      setAnswer({ topic: reference && kind !== "Mix rate" ? "Label" : kind, question: asked });
      setMessage(""); change("");
    } else setMessage("Choose a service or product.");
  }
  const dictatedForm = useDictatedForm(ask);
  const type = value => { change(value); setMessage(""); setAnswer({}); };
  return <div ref={top} className="protocol-glance-root space-y-3 text-[14px]">
    <Answers {...{ catalog, selected, selection, detail, topic, question, reference }} retry={retry}
      choose={t => { setAnswer({ topic: t, question: query || question }); setMessage(""); change(""); }} />
    <Filters {...{ catalog, grass }}
      chooseGrass={value => { setGrass(value); reset(); }}>
      <form ref={dictatedForm} onSubmit={e => { e.preventDefault(); ask(query); }} className="w-full" aria-label="Protocol search">
        <SearchInput aria-label="Search protocols" value={query} density="comfortable" className="min-h-12"
          onChange={e => type(e.target.value)} />
      </form>
    </Filters>
    {message && <p role="status" className="pg-muted">{message}</p>}
    <ProductChoices products={choices} pick={p => openProduct(p)} />
    {catalog.data && !choices.length && !visible.length && <p className="pg-muted">No matching services.</p>}
    <ServiceDownloads {...{ visible, selected, pick, params, setMessage }} />
  </div>;
}
