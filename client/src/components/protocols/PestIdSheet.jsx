// admin-ui-standard: v1
// Pest ID in the SOPs search: a pest, weed or plant problem by its name, its other names or its kind. A row opens its pictures, how to
// tell it, what to check and what it is confused with. Every word is the approved entry's own (owner 2026-12-24).
import React, { useMemo, useState } from "react";
import useAnswer from "../../hooks/useAnswer";
import { PestPhotoStrip, PestPhotoThumb } from "../tech/PestPhotos";
import { ActionFeedback } from "../ui";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";
import { folded, says } from "./sopGroups";

// "Ghost Ant (Tapinoma melanocephalum)" is a name and a scientific name. Either can hold brackets of its own.
const namesOf = (title) => title.match(/^(.*?)(?: \(((?:[^()]|\([^()]*\))+)\))?$/).slice(1);

const LookAlike = ({ other: { name, difference, photo } }) => (
  <div className="flex items-center gap-3">
    {photo && <PestPhotoThumb photo={photo} />}
    <div className="min-w-0 flex-1"><div className="font-medium">{name}</div><div>{difference}</div></div>
  </div>
);

export function PestFacts({ entry, name }) {
  return <>
    <SheetRows title="Safety" lines={[entry.safetyLine]} />
    <PestPhotoStrip photos={[...entry.photos, ...entry.libraryPhotos]} name={name} />
    <SheetRows title="Look for" lines={entry.traits} />
    <SheetRows title="Not to be confused with" lines={(entry.lookAlikes || []).map((other) => <LookAlike key={other.id} other={other} />)} />
    <SheetRows title="Hand check" lines={entry.fieldChecks} />
    <SheetRows title="Field notes" lines={(entry.techNotes || "").split("\n")} />
    <SheetRows title="About" lines={[entry.whatItMeans]} />
  </>;
}

// What the list has of the entry shows at once. What it is confused with comes with its own read.
function PestIdSheet({ entry, onClose }) {
  const { data, error, retry } = useAnswer(`/tech/knowledge/species/${encodeURIComponent(entry.id)}`);
  const [name, kind] = namesOf(entry.title);
  return (
    <InfoSheet title={name} note={kind} onClose={onClose}>
      {error && <ActionFeedback error onRetry={retry}>Could not load what it is confused with.</ActionFeedback>}
      <PestFacts entry={data?.entry || entry} name={name} />
    </InfoSheet>
  );
}

const withSearch = (entry) => {
  const names = [entry.title, entry.category, ...entry.aliases];
  const words = [entry.safetyLine, entry.whatItMeans, entry.techNotes, ...entry.traits, ...entry.fieldChecks];
  return { ...entry, search: { name: folded([entry.title]), names: folded(names), all: folded([...names, ...words]) } };
};

// From the best fit to the least: a word of its name, the start of one ("bee" of a beetle), its other names and its kind, a part of its
// name ("worm" of an armyworm), then what it says ("pellets" of a termite).
const FITS = [["name", "whole"], ["name", "start"], ["names", "start"], ["name"], ["all", "whole"], ["all", "start"]];
function searchEntries(entries, words) {
  const groups = FITS.map(() => []);
  entries.forEach((entry) => groups[FITS.findIndex(([part, how]) => says(entry.search[part], words, how))]?.push(entry));
  // The start of a word it says counts only when nothing else fits, or "rat" would find every "rather".
  const last = groups.pop();
  const found = groups.flat();
  return found.length ? found : last;
}

/** The entries that `words` find. There are hundreds, so they are read once someone searches, and then kept. */
export function usePestId(words) {
  const searching = words.length > 0;
  const [wanted, setWanted] = useState(false);
  if (searching && !wanted) setWanted(true);
  const { data, error, retry } = useAnswer(wanted && "/tech/knowledge/reference?section=species");
  const entries = useMemo(() => (data?.species || []).map(withSearch), [data]);
  return { searching, loaded: Boolean(data), error, retry, found: searching ? searchEntries(entries, words) : [] };
}

function EntryRow({ entry, onOpen }) {
  const [name, kind] = namesOf(entry.title);
  const photo = entry.libraryPhotos[0] || entry.photos[0];
  return <OpenRow picture={photo && <PestPhotoThumb photo={photo} />} name={name} note={kind} onOpen={() => onOpen(entry)} />;
}

/** What `usePestId` found, as a card. */
export default function PestIdRows({ searching, loaded, error, retry, found, className }) {
  const [open, setOpen] = useState(null);
  return <>
    {found.length > 0 && <RowCard title="Pest ID" className={className}>
      {found.map((entry) => <EntryRow key={entry.id} entry={entry} onOpen={setOpen} />)}
    </RowCard>}
    {searching && error && <ActionFeedback error onRetry={retry}>Could not load Pest ID.</ActionFeedback>}
    {searching && !error && !loaded && <ActionFeedback>Loading</ActionFeedback>}
    {open && <PestIdSheet entry={open} onClose={() => setOpen(null)} />}
  </>;
}
