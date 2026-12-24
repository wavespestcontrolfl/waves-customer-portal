// admin-ui-standard: v1
// The Pest ID section of the staff Protocols page: one search, one category picker, and rows that show the picture and the name.
import React, { useMemo, useState } from "react";
import { Card, SearchInput, Select, UiSurface } from "../ui";
import { PestPhotoStrip, PestPhotoThumb } from "../tech/PestPhotos";

export function EntryBody({ entry }) {
  return (
    <div className="grid gap-2 px-3 pb-4 text-ui-body text-zinc-900">
      {entry.safetyLine && <div className="tf-alert px-2.5 py-2">{entry.safetyLine}</div>}
      {(entry.photos || []).map((photo) => (
        <figure key={photo.id} className="m-0 max-w-xs">
          <img src={photo.photoUrl} alt={entry.title} loading="lazy" className="block w-full" style={{ borderRadius: 10 }} />
          {photo.caption && <figcaption>{photo.caption}</figcaption>}
        </figure>
      ))}
      <PestPhotoStrip photos={entry.libraryPhotos} name={entry.title} />
      {entry.whatItMeans && <div>{entry.whatItMeans}</div>}
      {entry.traits?.length > 0 && <div><strong>How to recognize:</strong> {entry.traits.join("; ")}</div>}
      {entry.fieldChecks?.length > 0 && <div><strong>What to check in the field:</strong> {entry.fieldChecks.join(" ")}</div>}
      {entry.techNotes && <div className="whitespace-pre-wrap"><strong>Field notes:</strong> {entry.techNotes}</div>}
    </div>
  );
}

export function PestIdRow({ item, expanded, onToggle }) {
  const entry = item.data;
  const [, name, detail] = item.title.match(/^(.*?)(?: \(([^()]+)\))?$/) || [null, item.title];
  return (
    <Card style={{ borderRadius: 14 }}>
      <button type="button" aria-expanded={expanded} onClick={onToggle} className="flex min-h-[72px] w-full items-center gap-3 border-0 bg-transparent p-3 text-left text-zinc-900">
        {entry.libraryPhotos?.length > 0
          ? <PestPhotoThumb photo={entry.libraryPhotos[0]} />
          : entry.photos?.length > 0 && <img src={entry.photos[0].photoUrl} alt="" loading="lazy" className="h-14 w-14 shrink-0 object-cover" style={{ borderRadius: 10 }} />}
        <span className="min-w-0 flex-1">
          <span className="block text-16 font-medium">{name}</span>
          {detail && <span className="block text-ui-caption text-ink-secondary">{detail}</span>}
        </span>
        <span aria-hidden="true" className="shrink-0 text-14 font-medium" style={{ color: "var(--tf-ocean)" }}>{expanded ? "Hide" : "Show"}</span>
      </button>
      {expanded && <EntryBody entry={entry} />}
    </Card>
  );
}

// Names that start with the words come first, so "ant" lists ants ahead of plant problems. Nothing that matches is left out.
function searchEntries(items, needle) {
  if (!needle) return items;
  const rank = ({ title }) => {
    const at = ` ${title.toLowerCase()}`.search(new RegExp(`[^a-z0-9]${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    return at >= 0 ? 0 : Number(!title.toLowerCase().includes(needle)) + 1;
  };
  return items.filter((item) => item.searchText.includes(needle)).sort((a, b) => rank(a) - rank(b));
}

export default function PestIdList({ items, query, onQueryChange, expandedId, onToggle }) {
  const [category, setCategory] = useState("");
  const categories = useMemo(() => [...new Set(items.map((item) => item.subtitle).filter(Boolean))].sort(), [items]);
  const shown = useMemo(
    () => searchEntries(items.filter((item) => !category || item.subtitle === category), query.trim().toLowerCase()),
    [items, category, query],
  );
  return (
    <UiSurface density="touch" className="grid min-w-0 gap-3">
      <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_280px]">
        <SearchInput aria-label="Search Pest ID" value={query} onChange={(event) => onQueryChange(event.target.value)} />
        <Select aria-label="Category" value={category} onChange={(event) => setCategory(event.target.value)}>
          <option value="">All categories</option>
          {categories.map((name) => <option key={name}>{name}</option>)}
        </Select>
      </div>
      {!shown.length && <Card className="p-5 text-center text-ui-body text-ink-secondary">{items.length ? "No matches. Try another word or category." : "No Pest ID entries available."}</Card>}
      {shown.map((item) => <PestIdRow key={item.uid} item={item} expanded={expandedId === item.uid} onToggle={() => onToggle(item.uid)} />)}
    </UiSurface>
  );
}
