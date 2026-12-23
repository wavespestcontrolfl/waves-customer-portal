// admin-ui-standard: v1
import { useState } from "react";
import { ThumbsUp } from "lucide-react";
import { Badge, Button } from "../../../components/ui";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import { reactionVerb } from "../../../components/admin/SmsLikeControls";
import { formatETTime } from "../../../lib/timezone";
import { adminFetch } from "./emailApi";

const joined = (...parts) => parts.filter(Boolean).join(" · ");

// The likes on one email, with the thumbs-up beside the email's other actions (children).
export default function EmailLike({ message, children }) {
  const [sentLike, setSentLike] = useState(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const like = message.office_like || sentLike;
  const confirmed = like?.status === "sent";
  const label = `Email a thumbs-up to ${message.from_name || message.from_address}`;
  const send = async () => {
    setSending(true);
    setError("");
    try {
      const response = await adminFetch(`/api/admin/email/message/${message.id}/like`, { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.office_like) setSentLike(data.office_like);
      else setError(data.error || "The like was not sent. Try again.");
    } catch {
      // The request may have arrived, so this does not say the like was not sent.
      setError("The connection dropped. Open the email again to see if the like was sent.");
    } finally {
      setSending(false);
    }
  };
  return <>
    {message.reactions?.map((reaction) => <p key={reaction.id} className="m-0 mt-2 break-words text-ink-secondary">
      {joined(`${reaction.emoji} ${reactionVerb(reaction.emoji)}`, reaction.name, formatETTime(reaction.at))}
    </p>)}
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {children}
      {like && <Badge tone={confirmed ? "neutral" : "warn"} title={confirmed ? "Thumbs-up emailed to the sender" : "The thumbs-up may not have reached the sender"}>
        <ThumbsUp size={12} strokeWidth={1.75} aria-hidden />
        {joined(like.by || "Office", formatETTime(like.at), !confirmed && "not confirmed")}
      </Badge>}
      {!like && message.likeable && <Button variant="primary" className="min-w-11" onClick={send} loading={sending} disabled={sending} title={label} aria-label={label}>
        <ThumbsUp size={20} strokeWidth={1.75} aria-hidden />
      </Button>}
    </div>
    {error && <ActionFeedback error className="mt-2">{error}</ActionFeedback>}
  </>;
}
