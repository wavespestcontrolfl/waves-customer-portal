// admin-ui-standard: v1
import { getAdminUser } from "../../lib/adminAuth";
import { useState } from "react";
import { useOutletContext } from "react-router-dom";
import { ThumbsUp } from "lucide-react";
import { Badge, Button } from "../ui";
import { formatETTime } from "../../lib/timezone";
import { likeableMessageId, sendOfficeLike } from "../../lib/smsLikes";

// Owner 2026-11-02, "SMS Like Button": the like button under a
// customer's newest text, the badge that shows who liked it, and the lines for
// customer likes on our texts. Used by Messages and the Customer 360 thread.

// The like route is not on the technician allow-list, so a technician login is
// never offered the button. The role is the server-returned one from the admin
// shell's Outlet context, else the stored login; unknown shows the button, as
// useCanAccessCalls does.
function storedStaffRole() {
  return getAdminUser()?.role || null;
}

// A click texts a thumbs-up to the customer (the server's like route), so the
// button shows a thumbs-up and its accessible name says so. onLiked(messageId, officeLike) runs after the send.
export function OfficeLikeButton({ messageId, customerName, onLiked }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const role = useOutletContext()?.user?.role || storedStaffRole();
  if (role === "technician") return null;
  const like = async () => {
    if (sending) return;
    setSending(true);
    setError("");
    try {
      const result = await sendOfficeLike(messageId);
      onLiked?.(messageId, result?.officeLike || null);
    } catch (e) {
      setError(e?.message || "The like was not sent.");
    } finally {
      setSending(false);
    }
  };
  const label = `Text a thumbs-up to ${customerName || "this customer"}`;
  return (
    <div className="flex flex-col items-start gap-1">
      <Button size="sm" variant="primary" className="min-w-11" onClick={like} loading={sending} title={label} aria-label={label}>
        <ThumbsUp size={20} strokeWidth={1.75} aria-hidden />
      </Button>
      {error ? <span role="alert" className="text-ui-body text-alert-fg">{error}</span> : null}
    </div>
  );
}

// The like on a Messages list row, beside Done (owner 2026-12-20): texts the
// thumbs-up without opening the thread, then marks the thread Done (onDone)
// and reports the like (onLiked). A refusal goes to onError: the button
// stays and the thread is not marked Done.
export function SmsThreadRowLikeButton({ thread, displayName, onDone, onLiked, onError }) {
  const [sending, setSending] = useState(false);
  const role = useOutletContext()?.user?.role || storedStaffRole();
  const messageId = likeableMessageId(thread.messages);
  if (!messageId || role === "technician") return null;
  const like = async (e) => {
    e.stopPropagation();
    setSending(true);
    onError("");
    try {
      const result = await sendOfficeLike(messageId);
      await onDone(thread, "done");
      onLiked(messageId, result?.officeLike || null);
    } catch (err) {
      onError(err?.message || "The like was not sent.");
    } finally {
      setSending(false);
    }
  };
  const label = `Text a thumbs-up to ${displayName || "this customer"}`;
  return (
    <Button size="sm" variant="primary" className="flex-shrink-0 min-h-11 min-w-11" loading={sending} onClick={like} title={label} aria-label={label}>
      <ThumbsUp size={20} strokeWidth={1.75} aria-hidden />
    </Button>
  );
}

// Who liked the customer's text, and when. "Not confirmed": the thumbs-up may
// not have reached the customer, and the text cannot get a second like.
export function OfficeLikeBadge({ like }) {
  if (!like) return null;
  const confirmed = like.status === "sent";
  const parts = [like.by || "Office", like.at ? formatETTime(like.at) : null, confirmed ? null : "not confirmed"].filter(Boolean);
  return (
    <Badge tone={confirmed ? "neutral" : "warn"} title={confirmed ? "Thumbs-up texted to the customer" : "The thumbs-up may not have reached the customer"}>
      <ThumbsUp size={12} strokeWidth={1.75} aria-hidden />
      {parts.join(" · ")}
    </Badge>
  );
}

// The like marks a bubble shows: who liked a customer's text, or the
// customer's likes on ours (badges: the map from smsLikeThread, keyed by id).
export function SmsLikeBadges({ message, badges }) {
  if (message?.direction === "inbound") return <OfficeLikeBadge like={message.officeLike} />;
  return <CustomerReactionLines badges={badges?.get(message?.id)} />;
}

// "Liked" for a thumbs-up, "Loved" for a heart, "Reacted" for any other emoji.
export function reactionVerb(emoji) {
  const bare = String(emoji || "").replace(/\ufe0f/g, "");
  if (bare === "\u{1F44D}") return "Liked";
  if (bare === "\u2764") return "Loved";
  return "Reacted";
}

// The customer's likes on one of our texts (collapseCustomerReactions), one
// short line each, e.g. "❤️ Loved · 4:33 PM". The emoji is the customer's
// own, from the message data. Only quiet likes arrive here as lines; a like
// that raised an alert stays a bubble.
export function CustomerReactionLines({ badges }) {
  if (!badges?.length) return null;
  return (
    <>
      {badges.map((b) => (
        <span key={b.id} className="block w-full basis-full text-ui-body text-current opacity-80" title="The customer reacted to this text">
          {[`${b.emoji} ${reactionVerb(b.emoji)}`, b.createdAt ? formatETTime(b.createdAt) : null].filter(Boolean).join(" · ")}
        </span>
      ))}
    </>
  );
}
