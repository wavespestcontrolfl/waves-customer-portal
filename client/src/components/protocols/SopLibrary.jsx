// admin-ui-standard: v1
// Every service's SOP under its heading, the approved pest photos, and one search over services and products (owner 2026-12-24).
// A row opens its pop-up. Every answer is the published SOP or the label's own words, never AI.
import React, { useEffect, useRef, useState } from "react";
import { DICTATED_EVENT } from "../../lib/dictationInsert";
import { etDateString } from "../../lib/timezone";
import { ActionFeedback, SearchInput, Select } from "../ui";
import { namedProduct, productSearch } from "./fieldProductSearch";
import SopPhotos from "./PestPhotos";
import ProductSheet, { productNote } from "./ProductSheet";
import ServiceSopSheet from "./ServiceSopSheet";
import { OpenRow, RowCard } from "./SheetRows";
import { useSopDownload } from "./sopDownload";
import { CATEGORY_WORDS, groupSops, photoIn, searchSops, searchWords } from "./sopGroups";
import useLibraryData, { LIBRARY_API } from "./useLibraryData";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthOf = (raw) => MONTHS.find((m) => m.toLowerCase() === raw?.slice(0, 3).toLowerCase())
  || MONTHS[Number(raw) - 1] || MONTHS[Number(etDateString().slice(5, 7)) - 1];

function GrassSelect({ tracks, grass, onGrass }) {
  return (
    <Select aria-label="Grass type" density="comfortable" value={grass} onChange={(event) => onGrass(event.target.value)}>
      <option value="">Grass type</option>
      {tracks.map(({ key, name }) => <option key={key} value={key}>{name}</option>)}
    </Select>
  );
}

// Same request as the PDF without pdf=1, so the screen and the file carry one revision.
function LibrarySop({ service, visit, month, grass, grassSelect, onMessage, ...sheet }) {
  const choice = service.isLawn && grassSelect;
  // A lawn SOP belongs to one grass, so nothing shows until someone says which.
  const waiting = Boolean(choice) && !grass;
  const query = new URLSearchParams({ serviceId: service.id, month, grass, ...(visit && { visit }) }).toString();
  const detail = useLibraryData(waiting ? "" : query);
  const { saving, message, download } = useSopDownload(onMessage);
  return <ServiceSopSheet {...{ service, choice, saving, message, ...sheet }} busy={saving} detail={waiting ? null : detail} retry={detail.retry}
    onDownload={() => download(`${LIBRARY_API}${query}&pdf=1`)} />;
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

// Every service and product, and what some words find among them. No words find every service and no product.
function useCatalog() {
  const { data, error, retry } = useLibraryData("services=1&includeProducts=1");
  const { services = [], products = [], references = [], grassTracks = [] } = data || {};
  const find = (text) => {
    const words = searchWords(text);
    return { searching: words.length > 0, services: searchSops(services, words), products: productSearch([...products, ...references], text) };
  };
  return { loaded: Boolean(data), error, retry, services, grassTracks, find };
}

function SopRows({ groups, products, onService, onProduct }) {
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

/** `view` is one of SOP_VIEWS. Inventory's ?category= link opens as a search, and a saved ?serviceKey= link on its SOP. */
export default function SopLibrary({ searchParams, view }) {
  const link = Object.fromEntries(searchParams);
  // The words belong to the view they were typed in, so another view starts with none.
  const [typed, setTyped] = useState({ view, text: CATEGORY_WORDS[link.category] || "" });
  if (typed.view !== view) setTyped({ view, text: "" });
  const query = typed.text;
  const [month] = useState(() => monthOf(link.month));
  const [grass, setGrass] = useState("");
  const [opened, setOpened] = useState({ id: link.serviceId || link.serviceKey, visit: link.card });
  const [product, setProduct] = useState(null);
  const [message, setMessage] = useState("");
  const { services, grassTracks, find, ...catalog } = useCatalog();

  const service = opened.id && services.find((s) => [s.id, s.serviceKey].includes(opened.id));
  const { searching, ...found } = find(query);
  const groups = groupSops(found.services, searching ? "all" : view);
  const grassSelect = grassTracks.length > 0 && <GrassSelect tracks={grassTracks} grass={grass} onGrass={setGrass} />;
  const openService = (s) => { setMessage(""); setOpened({ id: s.id }); };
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
      <LibraryState {...catalog} message={message} missing={opened.id && !service} none={searching && !groups.length && !found.products.length} />
      {view === "lawn" && !searching && grassSelect}
      <SopPhotos only={photoIn(view)} hidden={searching || view === "all"} />
      <SopRows groups={groups} products={found.products} onService={openService} onProduct={(p) => openProduct(p, p.choiceQuestion ?? query)} />
      {service && <LibrarySop {...{ service, month, grass, grassSelect }} visit={opened.visit} onMessage={setMessage} onProduct={openProduct} onClose={() => setOpened({})} />}
      {product && <ProductSheet {...product} onClose={() => setProduct(null)} />}
    </div>
  );
}
