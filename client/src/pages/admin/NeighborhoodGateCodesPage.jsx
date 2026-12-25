// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigationType, useSearchParams } from "react-router-dom";
import CommunityGatesPanel from "../../components/admin/CommunityGatesPanel";
import { SearchInput, UiSurface } from "../../components/ui";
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

export default function NeighborhoodGateCodesPage({ renderHubHeader }) {
  const [params, setParams] = useSearchParams();
  const { view, openId } = readAddress(params);
  const [version, reload] = useVersion(openId);
  const [search, setSearch] = useState("");
  const [words, setWords] = useState("");
  // New: a neighborhood is picked first, then its pop-up opens on a new entrance.
  const [picking, setPicking] = useState(false);
  const [addingTo, setAddingTo] = useState("");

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
  const list = { words, version, onOpen: openNeighborhood };

  return (
    <>
      {/* A Schedule tab: its views are the second row of the Schedule header. */}
      {renderHubHeader({
        secondarySections: VIEWS,
        secondaryActiveKey: view,
        onSecondaryChange: (key) => setParam("view", key === "neighborhoods" ? "" : key),
        secondaryAriaLabel: "Gate codes view",
        actions: [{ label: "New", onClick: () => setPicking(true) }],
      })}
      <UiSurface density="comfortable" className="min-h-full pb-36 md:pb-6">
        {view === "entrances" ? <CommunityGatesPanel /> : (
          <div className="ui-field mb-3">
            <SearchInput aria-label="Search people, addresses or neighborhoods" id="gate-code-search" value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
        )}
        {view === "review" && <Review words={words} version={version} linkTo={(id) => ({ search: withParam("neighborhood", id)(params).toString() })} />}
        {view === "neighborhoods" && <HoodList key={view} {...list} />}
        {view === "missing" && <HoodList key={view} missing {...list} />}
        {picking && <NewEntrance onPick={({ id }) => openNeighborhood(id, true)} onClose={() => setPicking(false)} />}
        {openId && <NeighborhoodSheet key={openId} id={openId} adding={addingTo === openId} onClose={() => openNeighborhood("")} onChanged={reload} onMerged={(target) => openNeighborhood(target.id)} />}
      </UiSurface>
    </>
  );
}
