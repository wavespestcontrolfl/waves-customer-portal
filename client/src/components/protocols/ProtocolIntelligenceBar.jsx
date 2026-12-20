// admin-ui-standard: v1
import { Button, Input } from "../ui";
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDownToLine } from "lucide-react";
import { adminFetch } from "../../lib/adminFetch";
import { productLabelLink } from "../../lib/product-label";
import { etDateString } from "../../lib/timezone";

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
    if (!params) return;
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
function Sources({ products, rates }) {
  if (!products.length) return <p>See the booked job for product details.</p>;
  return products.map((p, i) => {
    const label = productLabelLink({ labelUrl: p.labelUrl, epaRegNumber: p.epa });
    return <div key={i} className="pg-tile p-3">
      <strong>{p.product}</strong>{p.formulation && <span> · {p.formulation}</span>}
      {rates && (!p.directions?.length ? <p>Rate not verified. Check the label.</p> :
        p.directions.map((d, j) => <div key={j} className="mt-2">
          <strong>{[d.useSite, d.targets, d.method].filter(Boolean).join(" · ")}</strong>
          <p>{d.quote}</p>
          <a className={linkStyle} target="_blank" rel="noopener noreferrer" href={d.url}>Label · Page {d.page}</a>
        </div>))}
      <div className="flex flex-wrap items-center gap-x-4">
        {label ? <a className={linkStyle} target="_blank" rel="noopener noreferrer" href={label.href}>{label.text}</a> : <span>Label unavailable</span>}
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

function QuickAnswer({ topic, detail }) {
  if (!topic) return null;
  if (detail.error) return <p role="alert">Could not load this SOP.</p>;
  const data = detail.data;
  if (!data) return <p role="status">Checking…</p>;
  if (!data.available) return <p role="alert">No matching SOP for this visit.</p>;
  const month = topic === "This month";
  const text = month ? monthlyHighlights(data) : data.safetyRules;
  return <section aria-label={topic} aria-live="polite" className="space-y-2">
    {month || topic === "Safety" ?
      <div className="pg-tile p-3 space-y-2">
        {text.length ? text.slice(0, month ? 3 : text.length).map((line, i) => <p key={i}>{line}</p>) : <p>{month ? "Open the SOP for this visit." : "Check the product label and safety sheet."}</p>}
        {month && text.length > 0 && <p className="pg-muted">Check the booked job for conditions and amounts.</p>}
      </div> : <Sources products={data.products} rates={topic === "Mix rate"} />}
  </section>;
}

function Answers({ catalog, selected, selection, message, detail, topic, retry, choose }) {
  return <>
    {catalog.error ? <div role="alert">Could not load protocols. <Button variant="primary" density="comfortable" className="min-h-12 w-full" onClick={retry}>Retry</Button></div> :
      !catalog.data ? <p>Loading services…</p> : selection && !selected ? <p role="alert">Service unavailable.</p> : null}
    {message && <p role="status" className="pg-muted">{message}</p>}
    {selected && <section className="space-y-2">
      <h2 className="text-[20px] font-bold pg-heading">{selected.name}</h2>
      {detail.data?.available && <div className="pg-muted">
        {[detail.data.grass, detail.data.service?.month, detail.data.service?.visitTitle !== selected.name && detail.data.service?.visitTitle].filter(Boolean).join(" · ")}
      </div>}
      {!selected.available ? <p>{selected.isLawn ? "Select a grass type." : "SOP unavailable."}</p> : <>
        <div className="u-scroll-strip flex gap-1.5 overflow-x-auto" role="group" aria-label="Quick answers">
          {topics.map(t => <button key={t} className={active(topic === t)} aria-pressed={topic === t} onClick={() => { choose(t); }}>{t}</button>)}
        </div>
        <QuickAnswer topic={topic} detail={detail} />
      </>}
    </section>}
  </>;
}

function ServiceCategories({ services, category, filter }) {
  const keys = [...new Set(services.map(s => s.category).filter(Boolean))];
  const selected = React.useRef(null);
  useEffect(() => {
    if (category) selected.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [category, services]);
  return <div role="group" aria-label="Service category" className="u-scroll-strip flex w-full gap-2 overflow-x-auto">
    {["", ...keys].map(k => (
      <button type="button" key={k} ref={category === k ? selected : null}
        aria-pressed={category === k} className={active(category === k) + " whitespace-nowrap"}
        onClick={() => filter(k)}>{k ? groups[k] || k : "All services"}</button>
    ))}
  </div>;
}

function Filters({ catalog, services, category, month, grass, filter, chooseMonth, chooseGrass }) {
  return (
    <div className="flex flex-wrap gap-2 items-center">
      <h2 className="text-[20px] font-bold pg-heading mr-auto">Service SOPs</h2>
      <select aria-label="Protocol month" className="pg-input px-2" style={{ width: "auto" }} value={month} onChange={e => { chooseMonth(e.target.value); }}>
        {months.map(m => <option key={m}>{m}</option>)}
      </select>
      {catalog.data?.grassTracks?.length > 0 && <select aria-label="Grass type" value={grass} className="pg-input px-2" onChange={e => { chooseGrass(e.target.value); }}>
        <option value="">Grass type</option>
        {catalog.data.grassTracks.map(t => <option key={t.key} value={t.key}>{t.name}</option>)}
      </select>}
      <ServiceCategories services={services} category={category} filter={filter} />
    </div>
  );
}

function serviceSearch(services, query, category) {
  const needle = query.trim().toLowerCase();
  const matches = services.filter(s => s.name.toLowerCase().includes(needle));
  const visible = needle && (matches.length || !topicFor(needle)) ? matches : services.filter(s => !category || s.category === category);
  return { needle, matches, visible };
}

export default function ProtocolIntelligenceBar({ searchParams, query: sharedQuery, onQueryChange, onCatalogKeys, barSlot }) {
  const [text, setText] = useState("");
  const query = sharedQuery ?? text;
  const change = onQueryChange || setText;
  const [month, setMonth] = useState(() => initialMonth(searchParams.get("month")));
  const [grass, setGrass] = useState("");
  const [selection, setSelection] = useState(searchParams.get("serviceId") || searchParams.get("serviceKey") || "");
  const [stage, setStage] = useState(searchParams.get("card") || "");
  const [category, setCategory] = useState(searchParams.get("category") || "");
  const [topic, setTopic] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState("");
  const [reload, setReload] = useState(0);
  const filters = new URLSearchParams({ month, grass, reload });
  const catalog = useLibraryData("services=1&" + filters);
  const services = catalog.data?.services || [];
  const selected = services.find(s => s.id === selection || s.serviceKey === selection);
  const { needle, matches, visible } = serviceSearch(services, query, category);
  const params = s => new URLSearchParams({ serviceId: s.id, month, grass, ...(s === selected && stage ? { visit: stage } : {}) }).toString();
  const detail = useLibraryData(selected?.available ? params(selected) + "&reload=" + reload : "");
  useEffect(() => {
    if (catalog.data?.services) onCatalogKeys?.([...new Set(catalog.data.services.map(s => s.programKey).filter(Boolean))]);
  }, [catalog.data, onCatalogKeys]);
  useEffect(() => {
    const refresh = () => setReload(n => n + 1);
    window.addEventListener("online", refresh);
    return () => window.removeEventListener("online", refresh);
  }, []);
  const top = React.useRef(null);
  function pick(s) {
    top.current?.scrollIntoView?.({ block: "start" });
    setSelection(s.id);
    if (category && category !== s.category) setCategory(s.category);
    if (s !== selected) setStage("");
    setTopic(""); setMessage(""); change("");
  }
  function ask(e) {
    e.preventDefault();
    const kind = topicFor(query);
    if (needle && matches.length === 1) pick(matches[0]);
    else if (!matches.length && kind && selected?.available) { setTopic(kind); setMessage(""); change(""); }
    else setMessage(kind ? "Choose a service first." : "Choose a service or a quick answer below.");
  }
  async function download(s) {
    setBusy(s.id); setMessage("");
    try { await downloadServicePdf(params(s)); }
    catch { setMessage("Could not download this SOP. Check the service and visit."); }
    finally { setBusy(""); }
  }
  const bar = <form onSubmit={ask} className="protocol-glance-root flex items-center gap-2" aria-label="Protocol Intelligence Bar">
    <Input type="search" aria-label={barSlot ? "Search" : "Search protocols"} value={query} density="comfortable" className="flex-1 min-h-12"
      onChange={e => { change(e.target.value); setMessage(""); setTopic(""); }} />
    <Button type="submit" variant="primary" density="comfortable" className="min-h-12 shrink-0 px-4">Ask</Button>
  </form>;
  return <div ref={top} className="protocol-glance-root space-y-3 font-sans text-[14px]">
    {barSlot ? createPortal(bar, barSlot) : bar}
    <Answers {...{ catalog, selected, selection, message, detail, topic }} retry={() => setReload(n => n + 1)}
      choose={t => { setTopic(t); setMessage(""); change(""); }} />
    <Filters {...{ catalog, services, category, month, grass }}
      filter={value => { setCategory(value); setSelection(""); setStage(""); setTopic(""); setMessage(""); change(""); }}
      chooseMonth={value => { setMonth(value); setTopic(""); if (selected?.isMonthly) setStage(""); }}
      chooseGrass={value => { setGrass(value); setTopic(""); }} />
    {catalog.data && !visible.length && <p className="pg-muted">No matching services.</p>}
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
      {visible.map(s => <div key={s.id} className="flex items-stretch gap-2">
        <button className={active(selected === s) + " flex-1 min-w-0 text-left py-2"} aria-pressed={selected === s} onClick={() => pick(s)}>{s.name}</button>
        {s.available ? <Button variant="primary" density="comfortable" aria-label={"Download " + s.name + " SOP"} disabled={!!busy} onClick={() => download(s)} className="min-h-12 gap-1 px-2 w-28">
          {busy === s.id ? "Saving…" : "Download"}<ArrowDownToLine size={16} aria-hidden />
        </Button> : <span className="pg-muted inline-flex items-center justify-center w-28">{s.isLawn ? "Select grass" : "Unavailable"}</span>}
      </div>)}
    </div>
  </div>;
}
