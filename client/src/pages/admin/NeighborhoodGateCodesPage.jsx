// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { useLocation, useNavigationType, useSearchParams } from "react-router-dom";
import { SearchInput, UiSurface } from "../../components/ui";
import Entrances, { useScan } from "./gates/Entrances";
import HoodList from "./gates/HoodList";
import NeighborhoodSheet from "./gates/NeighborhoodSheet";
import NewEntrance from "./gates/NewEntrance";
import Review from "./gates/Review";

const VIEWS = [
  { key: "neighborhoods", label: "Neighborhoods" },
  { key: "review", label: "Review" },
  { key: "missing", label: "Missing" },
  { key: "entrances", label: "Entrances" },
];
// What bells and older links call them.
const OLD_NAMES = { found: "review", unplaced: "review", needs_confirm: "review", missing_codes: "missing", gates: "entrances" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEARCH_WAIT_MS = 250;

// The view and the neighborhood that is open over it are in the address, so a link can name them.
function readAddress(params) {
  const asked = params.get("view");
  const openId = params.get("neighborhood") || "";
  return {
    view: OLD_NAMES[asked] || VIEWS.find(({ key }) => key === asked)?.key || "neighborhoods",
    openId: UUID_RE.test(openId) ? openId : "",
  };
}

const withParam = (name, value) => (now) => {
  const next = new URLSearchParams(now);
  if (value) next.set(name, value);
  else next.delete(name);
  return next;
};

// Goes up when the lists have to be read again: after a change, and when a bell's link arrives on a page that is open already.
function useVersion(openId) {
  const [version, setVersion] = useState(0);
  const { key } = useLocation();
  const cameBy = useNavigationType();
  const seen = useRef(key);
  const reload = () => setVersion((now) => now + 1);
  useEffect(() => {
    if (seen.current !== key && cameBy === "PUSH" && !openId) reload();
    seen.current = key;
  }, [key, cameBy, openId]);
  return [version, reload];
}

/** For a technician: the neighborhoods on their route now, each with its codes to add or correct (owner 2026-12-27). The rest is the office's. */
export default function NeighborhoodGateCodesPage({ renderHubHeader, isAdmin = true }) {
  const [params, setParams] = useSearchParams();
  const address = readAddress(params);
  const { openId } = address;
  const view = isAdmin ? address.view : "neighborhoods";
  const [version, reload] = useVersion(openId);
  const [search, setSearch] = useState("");
  const [words, setWords] = useState("");
  // New: a neighborhood is picked first, then its pop-up opens on a new entrance. Under Entrances that is one on the map.
  const [picking, setPicking] = useState(false);
  const [addingTo, setAddingTo] = useState("");
  const [pinTo, setPinTo] = useState(null);
  const scan = useScan(reload);

  useEffect(() => {
    const timer = setTimeout(() => setWords(search.trim()), SEARCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const setParam = (name, value) => setParams(withParam(name, value), { replace: true });
  const openNeighborhood = (id, adding = false) => {
    setPicking(false);
    setAddingTo(adding ? id : "");
    setParam("neighborhood", id);
  };
  const picked = (hood) => {
    if (view !== "entrances") { openNeighborhood(hood.id, true); return; }
    setPicking(false);
    setPinTo(hood);
  };
  const list = { own: !isAdmin, words, version, onOpen: openNeighborhood };

  return (
    <>
      {/* A Schedule tab: its views are the second row of the Schedule header. */}
      {renderHubHeader(!isAdmin ? {} : {
        secondarySections: VIEWS,
        secondaryActiveKey: view,
        onSecondaryChange: (key) => setParam("view", key === "neighborhoods" ? "" : key),
        secondaryAriaLabel: "Gate codes view",
        actions: [
          { label: "Entrance", "aria-label": "New entrance", icon: Plus, onClick: () => setPicking(true) },
          ...(view === "entrances" ? [{ label: "Scan", onClick: scan.start, disabled: scan.busy }] : []),
        ],
      })}
      {/* A technician gets the 48 px controls of a field screen (the phone-first contract). */}
      <UiSurface density={isAdmin ? "comfortable" : "touch"} className="min-h-full pb-36 md:pb-6">
        <div className="ui-field mb-3">
          <SearchInput aria-label={isAdmin ? "Search people, addresses or neighborhoods" : "Search neighborhoods"} id="gate-code-search" value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
        {view === "review" && <Review words={words} version={version} linkTo={(id) => ({ search: withParam("neighborhood", id)(params).toString() })} />}
        {view === "neighborhoods" && <HoodList key={view} {...list} />}
        {view === "missing" && <HoodList key={view} missing {...list} />}
        {view === "entrances" && <Entrances words={words} version={version} scan={scan} addTo={pinTo} onAddTo={setPinTo} />}
        {picking && <NewEntrance onPick={picked} onClose={() => setPicking(false)} />}
        {openId && <NeighborhoodSheet key={openId} id={openId} own={!isAdmin} adding={addingTo === openId} onClose={() => openNeighborhood("")} onChanged={reload} onMerged={(target) => openNeighborhood(target.id)} />}
      </UiSurface>
    </>
  );
}
