// admin-ui-standard: v1
// One price-match email as staff read it: a line for a list, and the email in full (its subject, who it goes to,
// where it stands, its proof links, the email itself). The waiting drafts and the earlier emails share both.
// Only a waiting draft has buttons: its screen passes them in as children.
import { ChevronRight } from "lucide-react";
import { etParts, formatETDateTime } from "../../lib/timezone";
import { Button } from "../ui";
import { BrandName } from "./BrandLogo";

// The portal's link look, a full tap tall and wide.
const LINK = "u-focus-ring inline-flex min-h-11 min-w-11 shrink-0 items-center justify-end text-ui-body text-ink-primary underline underline-offset-2";

// " Dec 7, 6:02 AM", or nothing for a time that was never saved. The earlier emails go back years, so one from
// another year says which.
function on(ts) {
  if (!ts) return "";
  try {
    const at = new Date(ts);
    const year = etParts(at).year === etParts().year ? undefined : "numeric";
    return ` ${formatETDateTime(at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", year })}`;
  } catch {
    return ` ${ts}`;
  }
}

// Where a draft stands and since when: "sent Dec 7, 6:02 AM". One that went out of date has no day of its own.
function when(draft) {
  if (draft.status === "sent") return `sent${on(draft.sent_at)}`;
  if (draft.status === "dismissed") return `dismissed${on(draft.dismissed_at)}`;
  const state = { sending: "sending, ", superseded: "out of date, " }[draft.status] || "";
  return `${state}created${on(draft.created_at)}`;
}
const capital = (text) => text[0].toUpperCase() + text.slice(1);

// What became of a closed draft, under the line that says who closed it and when. One dismissed after a send was
// tried may have reached Mark: it never says "not sent". A scan takes a waiting draft off when its prices no longer
// hold, with or without a new one in its place.
function closedLine(draft) {
  if (draft.status === "superseded") return "Out of date, not sent.";
  if (draft.status !== "dismissed") return null;
  return draft.send_attempted_at ? `Dismissed after a send was tried. It may have reached ${draft.recipient}.` : "Not sent.";
}

// Defensive parse: the column is jsonb (returns an array), but tolerate a string.
function parseMatches(m) {
  if (Array.isArray(m)) return m;
  if (typeof m === "string") {
    try {
      return JSON.parse(m);
    } catch {
      return [];
    }
  }
  return [];
}

// A draft as a line in a list: its subject, which counts its items, then where it stands. `pressed` marks the one
// open beside the list; a line that opens a pop-up has none.
export function DraftRow({ draft, pressed, onClick }) {
  return (
    <Button
      variant="ghost"
      aria-pressed={pressed}
      onClick={onClick}
      className="h-auto w-full !justify-start gap-3 whitespace-normal !rounded-none border-b border-hairline border-zinc-200 p-4 text-left last:border-b-0 aria-pressed:!bg-[var(--waves-ice)]"
    >
      <span className="min-w-0 flex-1">
        <span className="block break-words text-ui-body font-medium text-ink-primary">{draft.subject}</span>
        <span className="block text-ui-body font-normal text-ink-secondary u-nums">{capital(when(draft))}</span>
      </span>
      <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
    </Button>
  );
}

export default function PriceMatchDraft({ draft, children }) {
  const proofRows = parseMatches(draft.matches).filter((m) => m && m.competitor && m.competitor.source_url);
  const closed = closedLine(draft);
  return (
    <>
      <h3 className="break-words text-ui-body font-medium">{draft.subject}</h3>
      <p className="mb-3 break-words text-ui-body text-ink-secondary u-nums">
        To {draft.recipient} · {when(draft)}{draft.sent_by ? ` by ${draft.sent_by}` : ""}
      </p>
      {children && <div className="ui-record-actions mb-4 empty:hidden">{children}</div>}
      {draft.status === "sent" && draft.message_id && <p className="mb-3 break-all text-ui-body text-ink-secondary">SendGrid ID {draft.message_id}</p>}
      {closed && <p className="mb-3 text-ui-body text-ink-secondary">{closed}</p>}
      {proofRows.length > 0 && (
        <>
          <h4 className="text-ui-body font-medium">Proof links</h4>
          <ul className="m-0 mb-4 list-none p-0">
            {proofRows.map((m, i) => (
              <li key={i} className="border-b border-hairline border-zinc-200 py-2 last:border-b-0">
                <span className="block break-words text-ui-body">{m.product || m.competitor.name || "Item"}</span>
                <span className="flex items-center justify-between gap-3 text-ui-body text-ink-secondary md:justify-start">
                  <span className="min-w-0">{m.competitor.vendor && <BrandName name={m.competitor.vendor} />}</span>
                  <a href={m.competitor.source_url} target="_blank" rel="noopener noreferrer" className={LINK}>See it</a>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      <h4 className="mb-2 text-ui-body font-medium">Email preview</h4>
      {/* The email as Mark gets it: white in both themes. */}
      <iframe
        title="Price-match email preview"
        srcDoc={draft.html}
        sandbox=""
        className="h-[560px] w-full rounded-md border border-hairline border-zinc-200 bg-white"
      />
    </>
  );
}
