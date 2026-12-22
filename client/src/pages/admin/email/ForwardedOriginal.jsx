// admin-ui-standard: v1
// What a forward adds under the message. The server puts it in when the email goes out.
export default function ForwardedOriginal({ forward }) {
  if (!forward) return null;
  return <section aria-label="Forwarded email" className="space-y-1 rounded-md bg-zinc-50 p-3">
    <p className="m-0 text-ui-caption text-ink-secondary">Added under your message</p>
    <p className="m-0 break-words">{forward.from ? `The email from ${forward.from}` : "The original email"}</p>
    <p className="m-0 break-words text-ink-secondary">{forward.files?.length ? `Attached: ${forward.files.join(", ")}` : "With any attachments it has"}</p>
  </section>;
}
