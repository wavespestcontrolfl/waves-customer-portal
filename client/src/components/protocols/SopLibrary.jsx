// admin-ui-standard: v1
// Every service's SOP under its heading, the approved pest photos, the guides, scripts and checklists, and one search over them, the
// products and Pest ID (owner 2026-12-24).
// A row opens its pop-up. Every answer is the published SOP, the label's own words, or an approved guide or entry, never AI.
import React, { useEffect, useRef, useState } from "react";
import { DICTATED_EVENT } from "../../lib/dictationInsert";
import { etDateString } from "../../lib/timezone";
import { fetchPdf } from "../PdfActions";
import { ActionFeedback, SearchInput, Select } from "../ui";
import FieldSheets, { useFieldSheets } from "./FieldSheets";
import { namedProduct, productSearch } from "./fieldProductSearch";
import PestIdRows, { usePestId } from "./PestIdSheet";
import SopPhotos from "./PestPhotos";
import ProductSheet, { productNote } from "./ProductSheet";
import ServiceSopSheet from "./ServiceSopSheet";
import { OpenRow, RowCard } from "./SheetRows";
import { CATEGORY_WORDS, groupSops, lineIn, namedSop, searchSheets, searchSops, searchWords } from "./sopGroups";
import { TreeShrubYear } from "./TreeShrubCard";
import useLibraryData, { LIBRARY_API } from "./useLibraryData";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
  .map((name) => ({ key: name.slice(0, 3), name }));
const monthOf = (raw) => (MONTHS.find(({ key }) => key.toLowerCase() === raw?.slice(0, 3).toLowerCase())
  || MONTHS[Number(raw) - 1] || MONTHS[Number(etDateString().slice(5, 7)) - 1]).key;

// `none` is what it says until one of the `options` is picked.
function Pick({ label, none, options, value, onPick }) {
  return (
    <Select aria-label={label} density="comfortable" value={value} onChange={(event) => onPick(event.target.value)}>
      {none && <option value="">{none}</option>}
      {options.map(({ key, name }) => <option key={key} value={key}>{name}</option>)}
    </Select>
  );
}

// Same request as the PDF without pdf=1, so the screen and the file carry one revision.
function LibrarySop({ service, visit, linkedMonth, grass, grassPick, onMessage, ...sheet }) {
  // Tree & Shrub opens on the year of each plan, where a month opens its card.
  const hasYear = service.programKey === "tree_shrub";
  const [month, setMonth] = useState(() => (hasYear && !linkedMonth ? "" : monthOf(linkedMonth)));
  // A lawn SOP belongs to one grass, so nothing shows until someone says which.
  const lawnPick = service.isLawn && grassPick;
  const waiting = !month || (Boolean(lawnPick) && !grass);
  // Where each step is a month, it starts on this one.
  const choice = !month ? <TreeShrubYear onMonth={setMonth} /> : service.isMonthly && (
    <div className="flex gap-3">{lawnPick}<Pick label="Month" none={hasYear && "Year"} options={MONTHS} value={month} onPick={setMonth} /></div>
  );
  const query = new URLSearchParams({ serviceId: service.id, month, grass, ...(visit && !service.isMonthly && { visit }) }).toString();
  const detail = useLibraryData(waiting ? "" : query);
  return <ServiceSopSheet {...{ service, choice, onMessage, ...sheet }} detail={waiting ? null : detail} retry={detail.retry}
    getPdf={() => fetchPdf(`${LIBRARY_API}${query}&pdf=1`)} />;
}

function LibraryState({ loaded, error, retry, message, missing, none }) {
  return <>
    {message && <ActionFeedback error>{message}</ActionFeedback>}
    {error && <ActionFeedback error onRetry={retry}>Could not load the SOPs.</ActionFeedback>}
    {!loaded && !error && <ActionFeedback>Loading</ActionFeedback>}
    {loaded && missing && <ActionFeedback error>Service unavailable.</ActionFeedback>}
    {loaded && none && <ActionFeedback>No matches.</ActionFeedback>}
  </>;
}

// Every service, guide, script, checklist and product, and what some words find among them. No words find all but the products.
function useCatalog() {
  const { data, error, retry } = useLibraryData("services=1&includeProducts=1");
  const { sheets, loaded: sheetsLoaded, ...sheetsState } = useFieldSheets();
  const { services = [], products = [], references = [], grassTracks = [] } = data || {};
  const find = (text) => {
    const words = searchWords(text);
    return {
      words, sheetsLoaded, searching: words.length > 0, services: searchSops(services, words),
      products: productSearch([...products, ...references], text), sheets: searchSheets(sheets, words),
    };
  };
  return { loaded: Boolean(data), error, retry, services, grassTracks, sheetsState, find };
}

// What a view shows of what was found: its own services and sheets, or while searching all of them.
function inView({ searching, sheetsLoaded, services, products, sheets }, pests, view) {
  const all = searching || view === "all";
  const groups = groupSops(services, all ? "all" : view);
  const shown = all ? sheets : sheets.filter(lineIn(view));
  // Nothing matches only once everything was looked through.
  const none = searching && sheetsLoaded && pests.loaded && ![groups, products, shown, pests.found].flat().length;
  return { none, rows: { groups, products, sheets: shown, pests } };
}

function SopRows({ groups, products, sheets, pests, onService, onProduct }) {
  return (
    <div className="lg:columns-2 lg:gap-6">
      {groups.map(({ title, services }) => (
        <RowCard key={title} title={title} className="mb-5 break-inside-avoid">
          {services.map((s) => (s.available || s.isLawn
            ? <OpenRow key={s.id} name={s.name} onOpen={() => onService(s)} />
            : <OpenRow key={s.id} name={s.name} note="No SOP" />))}
        </RowCard>
      ))}
      {products.length > 0 && <RowCard title="Products" className="mb-5 break-inside-avoid">
        {products.map((p) => <OpenRow key={p.id} name={p.product} note={productNote(p)} onOpen={() => onProduct(p)} />)}
      </RowCard>}
      <FieldSheets sheets={sheets} className="mb-5 break-inside-avoid" />
      <PestIdRows {...pests} className="mb-5 break-inside-avoid" />
    </div>
  );
}

// The search's form. The shared in-field mic says when it has put words in the box, and `ask` answers them.
function useSearchForm(ask) {
  const form = useRef(null);
  const latest = useRef(ask);
  latest.current = ask;
  useEffect(() => {
    const element = form.current;
    const onDictated = (event) => latest.current(event.target.value);
    element.addEventListener(DICTATED_EVENT, onDictated);
    return () => element.removeEventListener(DICTATED_EVENT, onDictated);
  }, []);
  return form;
}

// The SOP a link opens: ?serviceId= or ?serviceKey=, or a step of a program, as ?program=pest&visit=3 or ?program=lawn&month=Apr.
const linkedSop = ({ serviceId, serviceKey, program, visit, card, month }) => ({ id: serviceId || serviceKey, program, visit: card || visit, month });

/** `view` is one of SOP_VIEWS. A ?category= link opens as a search. `children` is what the page has under the list, out of the way while
 *  someone searches. */
export default function SopLibrary({ searchParams, ...props }) {
  // Another link starts the list over. The view is a filter on it and an open tool lies over it: neither is another link.
  const { view: _view, tool: _tool, ...link } = Object.fromEntries(searchParams);
  return <Library key={new URLSearchParams(link).toString()} link={link} {...props} />;
}

function Library({ link, view, children }) {
  // The words belong to the view they were typed in, so another view starts with none.
  const [typed, setTyped] = useState({ view, text: CATEGORY_WORDS[link.category] || "" });
  if (typed.view !== view) setTyped({ view, text: "" });
  const query = typed.text;
  const [grass, setGrass] = useState("");
  const [opened, setOpened] = useState(() => linkedSop(link));
  const [product, setProduct] = useState(null);
  const [message, setMessage] = useState("");
  const { services, grassTracks, sheetsState, find, ...catalog } = useCatalog();

  const service = namedSop(services, opened);
  const found = find(query);
  const pests = usePestId(found.words);
  const { rows, none } = inView(found, pests, view);
  const grassPick = grassTracks.length > 0 && <Pick label="Grass type" none="Grass type" options={grassTracks} value={grass} onPick={setGrass} />;
  const openSop = (sop) => { setMessage(""); setOpened(sop); };
  const openService = (s) => openSop({ id: s.id });
  const openProduct = (p, question) => setProduct({ product: p, question });

  // The keyboard's Go key, or words the mic just put in the box: one service, or one product named in full, opens at once.
  // Anything else is answered by the rows. There is no Search button (owner 2026-12-21).
  function ask(question) {
    const answer = find(question);
    const named = namedProduct(answer.products, question);
    if (answer.services.length === 1) openService(answer.services[0]);
    else if (named) openProduct(named, question);
    else return;
    // Closing the pop-up gives focus back here, not to the box, which would bring the phone's keyboard up.
    form.current.focus({ preventScroll: true });
    setTyped({ view, text: "" });
  }
  const form = useSearchForm(ask);

  return (
    <div className="space-y-5">
      <form ref={form} tabIndex={-1} aria-label="SOP search" className="outline-none" onSubmit={(event) => { event.preventDefault(); ask(query); }}>
        <SearchInput aria-label="Search SOPs" value={query} density="comfortable" className="min-h-12" onChange={(event) => setTyped({ view, text: event.target.value })} />
      </form>
      <LibraryState {...catalog} message={message} missing={opened.id && !service} none={none} />
      {view === "lawn" && !found.searching && grassPick}
      <SopPhotos only={lineIn(view)} hidden={found.searching || view === "all"} onStep={openSop} />
      <SopRows {...rows} onService={openService} onProduct={(p) => openProduct(p, p.choiceQuestion ?? query)} />
      {sheetsState.error && <ActionFeedback error onRetry={sheetsState.retry}>Could not load the guides, scripts and checklists.</ActionFeedback>}
      <div hidden={found.searching}>{children}</div>
      {service && <LibrarySop {...{ service, grass, grassPick }} visit={opened.id && opened.visit} linkedMonth={opened.month} onMessage={setMessage} onProduct={openProduct} onClose={() => setOpened({})} />}
      {product && <ProductSheet {...product} onClose={() => setProduct(null)} />}
    </div>
  );
}
