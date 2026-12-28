// admin-ui-standard: v1
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Sheet, SheetHeader, SheetBody } from '../ui/Sheet';
import { cn } from '../ui/cn';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { SearchInput } from '../ui/SearchInput';
import EmergencyContactsView from '../tech/EmergencyContactsView';
import { isAdminLogin } from '../../lib/adminAuth';
import CompanyDocuments from './CompanyDocuments';
import LinkCode from './LinkCode';
import { codeTitle } from '../../lib/quickLinkCodes';
import PrepGuideForm, { PREP_GUIDE_LINKS, EMAIL_AGAIN_LINKS } from './PrepGuideForm';

// The composers' Quick Links picker: one searchable sheet over links, prep
// guides and how-to guides. A guide row opens the send form (PrepGuideForm)
// instead of inserting anything. The SMS composer supplies its per-customer minted links (reschedule,
// re-service, review request, pay balance, latest estimate, referral, Auto
// Pay setup), the per-office Google review links, and the whole link library
// (sitemap-synced website pages + hand-managed rows). Presentation only: the
// parent owns the library fetch and what happens when a row is picked.
//
// onCode (owner 2026-12-21): each row also offers Code, which shows the link as a QR code; it returns the link for a
// row that has no address yet. A row marked codeOnly has no Text, a row marked noCode no Code. With `emergency` set,
// the emergency numbers sit on top of the list; that screen only calls, it never puts anything in a message. An admin
// login also has Company documents there (owner 2026-12-28), which only opens files for the office.

export const LINK_GROUP_ORDER = [
  ['customer', 'For this customer'],
  ['partners', 'Referral partners'],
  ['guides', 'Prep guides'],
  ['howto', 'How-to guides'],
  ['reviews', 'Reviews'],
  ['booking', 'Booking & quotes'],
  ['labels', 'Product labels'],
  ['app', 'Waves app'],
  ['website', 'Website'],
  ['social', 'Social'],
];
const GROUP_LABELS = Object.fromEntries(LINK_GROUP_ORDER);

// Case-insensitive AND-match across name, url, keywords, and the group label,
// mirroring how the rest of the admin searches behave: every whitespace-
// separated term must hit somewhere. Exported for tests.
export function linkMatchesQuery(link, query) {
  const terms = String(query || "").toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = [link.name, link.url, link.keywords, GROUP_LABELS[link.category] || link.category]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return terms.every((t) => hay.includes(t));
}

// Group + filter a flat link list into ordered render groups. Exported for tests.
export function buildLinkGroups(links, query, activeCategory) {
  const groups = [];
  for (const [key, label] of LINK_GROUP_ORDER) {
    if (activeCategory !== "all" && activeCategory !== key) continue;
    const rows = (links || []).filter(
      (l) => l.category === key && linkMatchesQuery(l, query),
    );
    if (rows.length) groups.push({ key, label, rows });
  }
  return groups;
}

const displayUrl = (url) => String(url || "").replace(/^https?:\/\//, "");

const ICONS = {
  customer: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  ),
  reviews: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  ),
  partners: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  ),
  link: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  ),
};

function rowSubtitle(link) {
  if (link.category === "partners") {
    return [link.phone, displayUrl(link.url), link.serviceArea].filter(Boolean).join(" · ");
  }
  return link.description || displayUrl(link.url) || "Personal link — looked up on insert";
}

function rowBadge(link, busy) {
  if (busy) return <Badge tone="neutral" className="shrink-0">Adding…</Badge>;
  if (link.category === "partners" && link.trade) return <Badge tone="neutral" className="shrink-0">{link.trade}</Badge>;
  if (link.dynamic) return <Badge tone="strong" className="shrink-0">This customer</Badge>;
  return null;
}

// A form row (prep guides) or a partner without a web page has no link to show.
const hasCode = (link) => !link.noCode && Boolean(link.dynamic || link.url) && !(link.pestType || link.sendForm);

const opensForm = (link) => Boolean(link.pestType || link.steps || link.sendForm);

// A screen of its own on top of the list: the emergency numbers, the company documents.
function ScreenRow({ shown, name, onOpen }) {
  if (!shown) return null;
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-1.5 border-b border-zinc-200">
      <span className="text-ui-body font-medium text-zinc-900">{name}</span>
      <Button aria-label={`Open ${name.toLowerCase()}`} onClick={onOpen}>Open</Button>
    </div>
  );
}

function LinkIcon({ link, className }) {
  return (
    <span className={cn("shrink-0 w-8 h-8 rounded-sm bg-zinc-100 text-zinc-700 place-items-center", className)}>
      {ICONS[link.category] || ICONS.link}
    </span>
  );
}

// A row with its own buttons: Text (or Open, for a form) and Code.
function ActionRow({ link, busyKey, onText, onCode }) {
  const verb = opensForm(link) ? "Open" : "Text";
  return (
    <div className="flex items-center gap-2 min-h-14 px-5 py-1.5" title={link.title || link.name}>
      <LinkIcon link={link} className="hidden sm:grid" />
      <span className="flex-1 min-w-0">
        <span className="block text-ui-body font-medium text-zinc-900 [overflow-wrap:anywhere]">{link.name}</span>
        {(link.description || !(link.dynamic || link.category === "labels")) && (
          <span className="text-ui-caption text-ink-secondary line-clamp-2">{rowSubtitle(link)}</span>
        )}
      </span>
      {!link.codeOnly && (
        <Button className="shrink-0" disabled={busyKey != null} aria-label={`${verb} ${link.name}`} onClick={() => onText(link)}>
          {busyKey != null && busyKey === link.key ? "Adding…" : verb}
        </Button>
      )}
      {hasCode(link) && (
        <Button className="shrink-0" disabled={busyKey != null} aria-label={`Code ${link.name}`} onClick={() => onCode(link)}>Code</Button>
      )}
    </div>
  );
}

function PickRow({ link, busyKey, onText }) {
  return (
    <button
      type="button"
      onClick={() => onText(link)}
      disabled={busyKey != null}
      title={link.title || link.name}
      className={cn(
        "w-full min-h-11 appearance-none border-0 bg-white flex items-center gap-3 text-left px-5 py-3 text-ui-body u-focus-ring",
        "hover:bg-zinc-50 disabled:opacity-60",
      )}
    >
      <LinkIcon link={link} className="grid" />
      <span className="flex-1 min-w-0">
        <span className="block text-ui-body font-medium text-zinc-900 truncate">{link.name}</span>
        <span className="block text-ui-caption text-ink-secondary truncate">{rowSubtitle(link)}</span>
      </span>
      {rowBadge(link, busyKey != null && busyKey === link.key)}
    </button>
  );
}

// One screen inside the sheet, with the way back to the list.
function SheetScreen({ onBack, disabled = false, children }) {
  return (
    <SheetBody>
      <Button variant="ghost" disabled={disabled} onClick={onBack} className="mb-4">Back</Button>
      {children}
    </SheetBody>
  );
}

// The rows that open a form to send a customer a guide or email; `noForms` leaves them out.
const formRows = (noForms) => (noForms ? [] : [...EMAIL_AGAIN_LINKS, ...PREP_GUIDE_LINKS]);

// The sheet's own list, with no screen over it.
const LIST = {};

export default function InsertLinkSheet({
  open,
  onClose,
  links,
  loading,
  error,
  onRetry,
  busyKey = null,
  onPick,
  onCode,
  emergency,
  groupCaptions = {},
  recipientSearch = "",
  prepChannel = "both", noForms,
  layer = 120,
}) {
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState("all");
  const [prepGuide, setPrepGuide] = useState(null);
  const [prepSending, setPrepSending] = useState(false);
  // The code or emergency screen shown over the list: { className, content }.
  const [screen, setScreen] = useState(LIST);
  const searchRef = useRef(null);

  // Fresh search each open — a stale filter from the last insert is never
  // what the operator wants for the next one.
  useEffect(() => {
    setScreen(LIST);
    if (open && !prepGuide) {
      setQuery("");
      setActiveCategory("all");
    }
  }, [open]);

  // The list remounts after Back; focus only after its input exists.
  useEffect(() => {
    if (!open || prepGuide || screen !== LIST) return undefined;
    const t = setTimeout(() => searchRef.current?.focus({ preventScroll: true }), 60);
    return () => clearTimeout(t);
  }, [open, prepGuide, screen]);

  const groups = useMemo(
    () => buildLinkGroups([...(links || []), ...formRows(noForms)], query, activeCategory),
    [links, query, activeCategory, noForms],
  );
  const hasQuery = Boolean(query.trim());
  const Row = onCode ? ActionRow : PickRow;
  const pickRow = (link) => (opensForm(link) ? setPrepGuide(link) : onPick(link));
  // Full width: the customer looks at the code, so it covers the inbox behind it.
  const showCode = (link) => setScreen({
    className: "!max-w-none",
    content: <LinkCode name={codeTitle(link)} getUrl={() => link.url || onCode(link)} />,
  });
  const showEmergency = () => setScreen({ className: "!max-w-3xl", content: <EmergencyContactsView active reporterId={emergency.reporterId} /> });
  const showDocuments = () => setScreen({ className: "", content: <CompanyDocuments /> });
  const close = () => {
    if (prepSending) return;
    setPrepGuide(null);
    onClose();
  };

  return (
    <Sheet open={open} onClose={close} width="sm" ariaLabel="Quick Links" layer={layer} className={screen.className} keepMounted={!!prepGuide}>
      <SheetHeader>
        <span className="text-14 font-medium text-zinc-900">Quick Links</span>
        <Button
          variant="ghost"
          onClick={close}
          disabled={prepSending}
          aria-label="Close"
          className="ui-icon-action"
        >
          <span aria-hidden>✕</span>
        </Button>
      </SheetHeader>
      {prepGuide ? (
        <SheetScreen disabled={prepSending} onBack={() => setPrepGuide(null)}>
          <PrepGuideForm active={open} guide={prepGuide} initialSearch={recipientSearch}
            initialChannel={prepChannel} onSendingChange={setPrepSending}
            onInsertSteps={() => { setPrepGuide(null); onPick(prepGuide); }} />
        </SheetScreen>
      ) : screen !== LIST ? (
        <SheetScreen onBack={() => setScreen(LIST)}>{screen.content}</SheetScreen>
      ) : <>
      <div className="px-5 pt-3 pb-2 border-b border-hairline border-zinc-200 shrink-0">
        <SearchInput
          ref={searchRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoComplete="off"
          aria-label="Search links"
        />
        <div className="u-scroll-strip -mx-1 flex gap-2 px-1 py-2.5 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
          {[["all", "All"], ...LINK_GROUP_ORDER].map(([key, label]) => (
            <Button
              key={key}
              aria-pressed={activeCategory === key}
              onClick={() => setActiveCategory(key)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      <SheetBody className="p-0">
        <ScreenRow shown={emergency} name="Emergency numbers" onOpen={showEmergency} />
        <ScreenRow shown={isAdminLogin()} name="Company documents" onOpen={showDocuments} />
        {/* Groups render from whatever links the parent passed — the
            customer rows are local config, so a library fetch that is still
            loading (or failed) must never take the reschedule/re-service
            inserts down with it. The library's own state renders below. */}
        {groups.map(({ key, label, rows }) => (
            <div key={key}>
              <div className="px-5 pt-3.5 pb-1 text-ui-label font-medium text-ink-secondary">
                {label}
              </div>
              {!hasQuery && groupCaptions[key] && (
                <div className="px-5 pb-2 text-ui-caption text-ink-secondary leading-normal">
                  {groupCaptions[key]}
                </div>
              )}
              {rows.map((link) => <Row key={link.key} link={link} busyKey={busyKey} onText={pickRow} onCode={showCode} />)}
            </div>
          ))}
        {loading && (
          <div className="px-5 py-4 text-ui-body text-ink-secondary">Loading the link library…</div>
        )}
        {!loading && error && (
          <div className="px-5 py-4 text-ui-body">
            <span className="text-alert-fg">{error}</span>{" "}
            {onRetry && (
              <Button variant="ghost" onClick={onRetry} className="underline">
                Retry
              </Button>
            )}
          </div>
        )}
        {!loading && !error && !groups.length && (
          <div className="px-5 py-6 text-ui-body text-ink-secondary leading-relaxed">
            No links match &ldquo;{query.trim()}&rdquo;.
            <br />
            Add it under Settings &rsaquo; Link Library and it shows up here.
          </div>
        )}
      </SheetBody>
      </>}
    </Sheet>
  );
}
