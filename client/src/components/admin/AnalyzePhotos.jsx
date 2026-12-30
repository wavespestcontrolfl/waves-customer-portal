// admin-ui-standard: v1
import { useEffect, useMemo, useState } from "react";
import { ScanSearch } from "lucide-react";
import { adminFetch } from "../../utils/admin-fetch";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Select, Switch, Textarea, cn } from "../ui";

const ANALYZE_PHOTOS_MAX = 5;
// Mirrors MESSAGE_PHOTO_ALLOWED_MIME in server/services/photo-assessment-create.js
// — only these get resized+analyzed server-side; a non-image MMS (video,
// audio, vcard) must never appear in the picker or count toward "has photos".
const ANALYZE_PHOTOS_ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

// Pure: flat, newest-first list of every inbound photo in `messages`,
// filtered to `allowedMime` — one entry per media item, not per message,
// since one MMS can carry several photos. Module-level (not a SmsTab
// closure) so it is unit-testable on its own and SmsTab's own body gains
// only the one useMemo call site below, not this function's branching.
// Shared by the general inbox (activeThread.messages) and the Customer
// 360-embedded composer (customerMessages) — see AnalyzePhotosAction below.
export function collectAnalyzablePhotos(messages, allowedMime) {
  if (!Array.isArray(messages)) return [];
  const items = [];
  for (const m of messages) {
    if (m.direction !== "inbound" || !Array.isArray(m.media)) continue;
    for (const media of m.media) {
      if (!media?.url || !media?.key) continue;
      const mime = String(media.contentType || media.mimeType || "").toLowerCase();
      if (!allowedMime.has(mime)) continue;
      // customerId is who a reply goes to, and is null on a text from a customer's second number; linkedCustomerId is whose record the text is on.
      items.push({ messageId: m.id, key: media.key, url: media.url, createdAt: m.createdAt, customerId: m.linkedCustomerId || m.customerId || null });
    }
  }
  items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return items;
}

// Why these photos cannot be analyzed together, or "".
function selectionProblem(selected, fixedCustomerId) {
  if (!selected.length) return "Select at least one photo.";
  // General inbox: thread membership is keyed by phone, and a shared or
  // reassigned number can hold messages from more than one customer — the
  // open thread's own customerId is not trustworthy enough to attribute a
  // submission. Derive it from the SELECTED photos' own messages instead,
  // and refuse to guess when they disagree. Mirrors the server's
  // resolveMessagePhotos: null (an unlinked message) is a DISTINCT
  // ownership state, not "no opinion" — filtering it out first would let
  // a customer-linked photo mixed with an unlinked one silently pass as
  // "one distinct customer". The Customer 360-embedded composer is
  // exempt: fixedCustomerId there is the mount's own prop, not a thread
  // guess.
  const owners = new Set(selected.map((p) => p.customerId || null));
  return !fixedCustomerId && owners.size > 1
    ? "Selected photos belong to different customers — pick photos from one customer."
    : "";
}

function requestAnalysis({ type, selected, fixedCustomerId, note }) {
  return adminFetch(`/admin/photo-assessments/${type}`, {
    method: "POST",
    body: JSON.stringify({
      message_photos: selected.map((p) => ({ message_id: p.messageId, key: p.key })),
      // Only the Customer 360-embedded mode passes customer_id — general
      // inbox submissions let the server default it from the selected
      // messages' own conversation (same "first rung wins" rule the
      // admin-created path already uses), never a thread-level guess.
      customer_id: fixedCustomerId || undefined,
      note: note.trim() || undefined,
    }),
  });
}

function PhotoPicker({ photos, selectedKeys, onToggle, busy }) {
  return (
    <div>
      <label className="block text-14 text-zinc-500 mb-1">
        Photos ({selectedKeys.size}/{ANALYZE_PHOTOS_MAX} selected)
      </label>
      {photos.length === 0 ? (
        <div className="text-14 text-zinc-500">No inbound photos in this thread.</div>
      ) : (
        <div className="grid grid-cols-3 gap-2">
          {photos.map((p, index) => {
            const checked = selectedKeys.has(p.key);
            const capped = !checked && selectedKeys.size >= ANALYZE_PHOTOS_MAX;
            return (
              <label
                key={p.key}
                className={cn(
                  "relative block rounded-sm border-hairline overflow-hidden cursor-pointer",
                  checked ? "border-zinc-900" : "border-zinc-300",
                  capped && "opacity-40 cursor-not-allowed",
                )}
                style={{ aspectRatio: "1 / 1" }}
              >
                <img
                  src={p.url}
                  alt="Inbound MMS attachment"
                  className="absolute inset-0 w-full h-full object-cover"
                />
                <div className="absolute top-1 left-1 flex rounded-full bg-white p-1">
                  <Switch
                    aria-label={`Photo ${index + 1}`}
                    checked={checked}
                    disabled={capped || busy}
                    onChange={() => onToggle(p.key)}
                  />
                </div>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

// "Analyze photos" — pulls inbound MMS photos from the open thread straight
// into the photo-assessment pipeline (POST /admin/photo-assessments/:type
// with message_photos, same server-side analysis lawn/pest funnel rows use).
// `photos` is a flat, newest-first list of { messageId, key, url, customerId }
// built from the active thread's inbound messages — one entry per media
// item, not per message, since one MMS can carry several photos.
// `fixedCustomerId`/`fixedCustomerName` are set ONLY for the Customer 360-
// embedded composer, where the customer is the mount's own prop, not a
// thread-derived guess — see the general-inbox note on AnalyzePhotosAction.
function AnalyzePhotosDialog({ open, onClose, photos, fixedCustomerId, fixedCustomerName, onCreated, layer }) {
  const [type, setType] = useState("lawn");
  // Selections are keyed by the photo's own S3 key (globally unique), NOT
  // array index — the inbox polls every ~30s and can replace `photos` with a
  // new array (a fresh inbound MMS shifts everything newest-first) while
  // this dialog sits open. Index-based selection would then silently submit
  // whatever photo happened to land on the same position instead of what the
  // operator actually checked.
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setType("lawn");
    // Most recent photo (index 0 — the list is already newest-first) starts checked.
    setSelectedKeys(new Set(photos.length ? [photos[0].key] : []));
    setNote("");
    setError("");
    setBusy(false);
    // Only reset when the dialog opens — re-running on every `photos`
    // recompute would clobber the operator's picks mid-edit. `photos` is
    // deliberately left out of the deps for that reason.
  }, [open]);

  const toggle = (key) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else if (next.size < ANALYZE_PHOTOS_MAX) {
        next.add(key);
      }
      return next;
    });
  };

  const submit = async () => {
    if (busy) return;
    const selected = photos.filter((p) => selectedKeys.has(p.key));
    const problem = selectionProblem(selected, fixedCustomerId);
    setError(problem);
    if (problem) return;
    setBusy(true);
    try {
      const data = await requestAnalysis({ type, selected, fixedCustomerId, note });
      onClose();
      onCreated(type, data.id);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} aria-label="Analyze photos from this thread" layer={layer}>
      <DialogHeader>
        <DialogTitle>Analyze photos from this thread</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
        <div>
          <label className="block text-14 text-zinc-500 mb-1">Type</label>
          <Select value={type} onChange={(e) => setType(e.target.value)} disabled={busy}>
            <option value="lawn">Lawn assessment</option>
            <option value="pest">Pest identification</option>
            <option value="tree_shrub">Tree &amp; shrub assessment</option>
          </Select>
        </div>
        {fixedCustomerId ? (
          <div>
            <label className="block text-14 text-zinc-500 mb-1">Customer</label>
            <div className="text-14 text-zinc-900">{fixedCustomerName || "Linked customer"}</div>
          </div>
        ) : null}
        <PhotoPicker photos={photos} selectedKeys={selectedKeys} onToggle={toggle} busy={busy} />
        <div>
          <label className="block text-14 text-zinc-500 mb-1" htmlFor="analyze-photos-note">{type === "lawn" ? "What should we know? (optional)" : "Notes (optional)"}</label>
          <Textarea id="analyze-photos-note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} disabled={busy} />
        </div>
        {error ? <div className="text-14 text-alert-fg">{error}</div> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button onClick={submit} disabled={busy || !selectedKeys.size}>{busy ? "Analyzing…" : "Run analysis"}</Button>
      </DialogFooter>
    </Dialog>
  );
}

// Analyze photos — the button and its dialog, shared by every text message box. It renders nothing for a thread with no
// inbound photos. A technician may analyze only a customer's photos, so an unknown sender's are left out for them. `customer` ({ id, name }) is
// set only where the box itself is that customer's: a thread keyed by phone can hold messages from more than one customer
// (a shared or reassigned number), so there the dialog derives the customer from the photos picked. `layer` raises the
// dialog over the screen the box is on.
export default function AnalyzePhotosAction({ active = true, isAdmin, messages, customer, layer, onCreated }) {
  const [open, setOpen] = useState(false);
  const photos = useMemo(() => collectAnalyzablePhotos(messages, ANALYZE_PHOTOS_ALLOWED_MIME)
    .filter((photo) => isAdmin || customer?.id || photo.customerId), [messages, isAdmin, customer?.id]);
  if (photos.length === 0) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Run a lawn, pest, or tree & shrub assessment on photos from this thread"
        aria-label="Analyze photos"
        className="ui-mic u-focus-ring"
        style={{ "--mic-size": "38px" }}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <ScanSearch size={18} strokeWidth={2.2} aria-hidden />
      </button>
      <AnalyzePhotosDialog
        open={active && open}
        onClose={() => setOpen(false)}
        photos={photos}
        fixedCustomerId={customer?.id || null}
        fixedCustomerName={customer?.name}
        layer={layer}
        onCreated={onCreated}
      />
    </>
  );
}
