// admin-ui-standard: v1
// Links, Citations: the directories that list us, and what the audit read on each page.
import { ActionFeedback, Badge, Button, Card, CardBody, CardTitle, CloseButton, Field, Input, Select, buttonStyles } from "../../../components/ui";
import { SeoLoad, SeoSearchBox, useSeoSearch } from "./SeoLongList";

// Directory-listing audit states (server/services/seo/citation-auditor.js).
// "fetch-blocked" = the page could not be read; it never means the listing is missing.
const STATES = [
  ["mismatched", "Mismatched", "alert"],
  ["missing", "Missing", "strong"],
  ["fetch-blocked", "Unreadable", "warn"],
  ["unverified", "Unverified", "neutral"],
  ["verified", "Verified", "accent"],
];
const STATE = Object.fromEntries(STATES.map(([key, label, tone]) => [key, { label, tone }]));
const stateOf = (c) => STATE[c.status] || { label: c.status, tone: "neutral" };

const BLOCK_REASON = {
  no_listing_url: "No listing URL recorded",
  challenge: "Bot challenge or captcha",
  empty_or_js_only: "Page has no readable text (JS-only)",
  no_nap_found: "No name or phone found on the page",
  phone_not_found: "Name found, phone not shown",
  non_html: "Not an HTML page",
  blocked_host: "Address not allowed to be fetched",
  truncated: "Page too large to read fully",
  soft_404: "Page says it was not found",
};
const seenWords = (seen, none, joiner) => [].concat(seen ?? none).join(joiner);
const blockReason = (reason) => BLOCK_REASON[reason] || (/^http_/.test(reason || "") ? `HTTP ${reason.slice(5)}` : reason) || "";

function citationDetail(c) {
  const d = c.status_detail || {};
  if (c.status === "mismatched" && Array.isArray(d.mismatches))
    return d.mismatches.map((m) => `${m.field}: expected ${m.expected}, saw ${seenWords(m.seen, "nothing", " / ")}`).join("; ");
  if (d.reason === "phone_unconfirmed")
    return `Name found, but none of the phones shown is ours (saw ${seenWords(d.seen, "none", ", ")})`;
  if (d.reason === "address_unconfirmed")
    return `Name and phone match, but the address shown could not be confirmed (saw ${d.seen})`;
  return c.status === "fetch-blocked" || d.reason === "no_listing_url" ? blockReason(d.reason) : "";
}

// One citation row is edited at a time. The editor reads and writes only the existing
// PUT /admin/seo/citations/:id; the list is reloaded from /admin/seo/backlinks after a save.
function CitationEditor({ c, edit, setEdit, locations, saving, error, onSave }) {
  const box = (name) => ({ value: edit[name], onChange: (e) => setEdit({ ...edit, [name]: e.target.value }) });
  const mark = (status) => ({ variant: "row", disabled: saving || c.status === status, onClick: () => onSave(c.id, { status }) });
  return (
    <div className="space-y-3 pb-3">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_220px]">
        <Field label="Listing URL"><Input {...box("listing_url")} /></Field>
        <Field label="Office">
          <Select {...box("location_id")}>
            <option value="">Any office</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Field>
      </div>
      <div className="grid grid-cols-3 gap-2 sm:w-96">
        <Button disabled={saving} onClick={() => onSave(c.id, { listing_url: edit.listing_url, location_id: edit.location_id })}>
          {saving ? "Saving…" : "Save"}
        </Button>
        <Button {...mark("missing")}>Missing</Button>
        <Button {...mark("unverified")}>Unverified</Button>
      </div>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </div>
  );
}

const ROW_BUTTON = "min-w-[88px] no-underline";

function CitationRow({ c, canEdit, editing, onToggle }) {
  const { label, tone } = stateOf(c);
  const detail = citationDetail(c);
  return (
    <div className="flex flex-wrap items-center gap-2 py-2">
      <div className="min-w-0 basis-full text-14 [overflow-wrap:anywhere] sm:flex-1 sm:basis-0">
        <div className="font-medium text-zinc-900">{c.directory_name}</div>
        {detail && <div className="text-ink-secondary">{detail}</div>}
      </div>
      <Badge tone={tone} className="mr-auto sm:mr-2">{label}</Badge>
      {c.listing_url && (
        <a href={c.listing_url} target="_blank" rel="noopener noreferrer" aria-label={`View ${c.directory_name}`}
          className={buttonStyles({ variant: "row", density: "comfortable", className: ROW_BUTTON })}>
          View
        </a>
      )}
      {canEdit && (editing
        ? <CloseButton onClick={onToggle} />
        : <Button variant="row" className={ROW_BUTTON} onClick={onToggle}>Edit</Button>)}
    </div>
  );
}

// What the citation search reads: the directory, its audit state in words, and the listing address.
const citationText = (c) => `${c.directory_name} ${stateOf(c).label} ${c.listing_url || ""}`;

// `editor` is held by the Links page, so switching sections mid-edit or mid-save loses nothing.
export default function CitationsPanel({ data, canRunSeoActions, editor }) {
  const { edit, setEdit, saving, error, save, toggle } = editor;
  const stats = data.citationStats || {};
  const counted = STATES.filter(([key]) => stats[key] > 0);
  const search = useSeoSearch(data.citations, citationText);
  if (search.total === 0) return <Card className="p-8 text-center text-ink-secondary">No citations yet</Card>;
  return (
    <Card>
      <CardBody>
        <CardTitle>Directory citations ({search.total})</CardTitle>
        <div className="mb-3 mt-1 flex flex-wrap gap-x-4 gap-y-1">
          {counted.map(([key, label, tone]) => <Badge key={key} tone={tone}>{label} {stats[key]}</Badge>)}
        </div>
        <SeoSearchBox search={search} label="Search citations" none="No matching citations." className="mb-2" />
        <div className="divide-y divide-x-0 divide-solid divide-zinc-200">
          {search.pages.shown.map((c, i) => (
            <div key={c.id || i}>
              <CitationRow c={c} canEdit={canRunSeoActions} editing={edit?.id === c.id} onToggle={() => toggle(c)} />
              {edit?.id === c.id && (
                <CitationEditor c={c} edit={edit} setEdit={setEdit} locations={data.citationLocations || []} saving={saving} error={error} onSave={save} />
              )}
            </div>
          ))}
        </div>
        <SeoLoad pages={search.pages} className="mt-3" />
      </CardBody>
    </Card>
  );
}
