import { addressesIn } from "./replyAddress";

// The Cc and Bcc a send carries: only the lines that hold something.
export const filledCopies = (copies) => Object.fromEntries(["cc", "bcc"]
  .map((name) => [name, (copies?.[name] || "").trim()]).filter(([, line]) => line));

// The draft fields for a scheduled email taken back: none when it had no copies.
export const restoredCopies = ({ cc = "", bcc = "" }) => (cc || bcc ? { cc, bcc } : null);

const forwardId = (email) => email?.forward?.id || email?.forwardEmailId || null;

// Whether two emails go to the same extra people, however the lines are typed, and forward the same email.
export const sameCopies = (a, b) => forwardId(a) === forwardId(b) && ["cc", "bcc"].every((name) =>
  addressesIn(a?.[name]).sort().join() === addressesIn(b?.[name]).sort().join());

// The same comparison, for a stored fingerprint: nothing when an email has no copies and forwards nothing.
export const copiesPrint = (email) => [...Object.entries(filledCopies(email)).map(([name, line]) => `${name}:${addressesIn(line).sort().join()}`), forwardId(email)].filter(Boolean);

// A reply's text and its Cc and Bcc go together.
export const withReply = (drafts, id, text, copies = null) => ({
  ...drafts, replies: { ...drafts.replies, [id]: text }, copies: { ...drafts.copies, [id]: copies || undefined },
});

// A new email needs someone to go to, and words unless it forwards something.
export const composeReady = ({ to, body, forward }) => Boolean(to.trim() && (body.trim() || forward));

// A new email that forwards `message`, ready for a recipient.
export function forwardDraft(message) {
  const subject = String(message.subject || "").trim();
  return { to: "", subject: /^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`, body: "", forward: {
    id: message.id, from: message.from_name || message.from_address, files: (message.attachments || []).map((file) => file.filename) } };
}

// What a new email sends, now or later.
export const composePayload = (form) => ({
  to: form.to.trim(), ...filledCopies(form), subject: form.subject.trim(), body: form.body, forwardEmailId: form.forward?.id,
});
