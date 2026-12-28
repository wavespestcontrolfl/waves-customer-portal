// One price-match email as staff read it: a line for a list, and the email in full (where it stands, who it
// goes to, its proof links, the email itself). The waiting drafts and the earlier emails share both.
// Only a waiting draft has buttons: its screen passes them in as children.
import { ChevronRight, ExternalLink } from "lucide-react";
import { etParts, formatETDateTime } from "../../lib/timezone";
import { Badge, Button, Card, CardHeader, buttonStyles, cn } from "../ui";
import { BrandName } from "./BrandLogo";

// What staff call each state. The stored word never shows.
const STATE = { pending: "Waiting", sending: "Sending", sent: "Sent", dismissed: "Dismissed", superseded: "Out of date" };

// "Dec 7, 6:02 AM". The earlier emails go back years, so one from another year says which.
function fmt(ts) {
  if (!ts) return "—";
  try {
    const at = new Date(ts);
    const year = etParts(at).year === etParts().year ? undefined : "numeric";
    return formatETDateTime(at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", year });
  } catch {
    return String(ts);
  }
}

// When a draft reached its state: "sent Dec 7, 6:02 AM". One that went out of date has no day of its own.
function when(draft) {
  if (draft.status === "sent") return `sent ${fmt(draft.sent_at)}`;
  if (draft.status === "dismissed") return `dismissed ${fmt(draft.dismissed_at)}`;
  return `created ${fmt(draft.created_at)}`;
}
const capital = (text) => text[0].toUpperCase() + text.slice(1);
const items = (count) => `${count} item${count === 1 ? "" : "s"}`;

// Why a draft is closed, said once. One dismissed after a send was tried may have reached Mark: it never says "not sent".
// A scan takes a waiting draft off when its prices no longer hold, with or without a new one in its place.
function closedLine(draft) {
  if (draft.status === "superseded") return "Out of date, not sent.";
  if (draft.status !== "dismissed") return null;
  return draft.send_attempted_at ? `Dismissed after a send was tried. It may have reached ${draft.recipient}.` : "Dismissed, not sent.";
}

// Defensive parse — the column is jsonb (returns an array), but tolerate a string.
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

// A draft as a line in a list. `pressed` marks the one open beside the list; a line that opens a pop-up has none.
export function DraftRow({ draft, pressed, onClick }) {
  return (
    <Button
      variant="ghost"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "h-auto w-full justify-start whitespace-normal rounded-none border-b border-l-2 border-hairline border-zinc-200 p-4 text-left",
        pressed ? "border-l-zinc-900 bg-zinc-100" : "border-l-transparent",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <Badge tone={draft.status === "sending" ? "strong" : "neutral"}>{STATE[draft.status]}</Badge>
          <span className="text-ui-caption font-normal text-ink-secondary u-nums">{items(draft.included_count)}</span>
        </div>
        <div className="break-words text-ui-body font-medium text-ink-primary">{draft.subject}</div>
        <div className="mt-1 text-ui-caption font-normal text-ink-secondary u-nums">{capital(when(draft))}</div>
      </div>
      <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-ink-secondary" />
    </Button>
  );
}

export default function PriceMatchDraft({ draft, children }) {
  const proofRows = parseMatches(draft.matches).filter((m) => m && m.competitor && m.competitor.source_url);
  const closed = closedLine(draft);
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Badge tone={draft.status === "sending" ? "strong" : "neutral"}>{STATE[draft.status]}</Badge>
        <span className="break-words text-ui-caption text-ink-secondary u-nums">
          To {draft.recipient} · {items(draft.included_count)} · {when(draft)}
          {draft.sent_by ? ` by ${draft.sent_by}` : ""}
        </span>
      </div>
      <h3 className="mb-3 break-words text-ui-body font-medium">{draft.subject}</h3>
      <div className="ui-record-actions mb-4">
        {children}
        {draft.status === "sent" && (
          <span className="break-all text-ui-body font-medium">Sent{draft.message_id ? ` · ${draft.message_id}` : ""}</span>
        )}
        {closed && <span className="text-ui-body text-ink-secondary">{closed}</span>}
      </div>
      {proofRows.length > 0 && (
        <Card className="mb-4 overflow-hidden">
          <CardHeader>
            <h4 className="text-ui-body font-medium">Proof links</h4>
          </CardHeader>
          {proofRows.map((m, i) => (
            <div key={i} className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline border-zinc-200 p-3 last:border-b-0">
              <span className="min-w-0 break-words text-ui-body">
                {m.product || m.competitor.name || "Item"}
                {m.competitor.vendor ? (
                  <span className="text-ink-secondary">
                    {" "}
                    · <BrandName name={m.competitor.vendor} />
                  </span>
                ) : null}
              </span>
              <a
                href={m.competitor.source_url}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonStyles({ variant: "ghost", density: "comfortable" })}
              >
                View listing <ExternalLink size={16} aria-hidden="true" />
              </a>
            </div>
          ))}
        </Card>
      )}
      <h4 className="mb-2 text-ui-body font-medium">Email preview</h4>
      <iframe
        title="Price-match email preview"
        srcDoc={draft.html}
        sandbox=""
        className="h-[560px] w-full rounded-md border border-hairline border-zinc-200 bg-white"
      />
    </>
  );
}
