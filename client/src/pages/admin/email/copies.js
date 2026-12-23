import { addressesIn } from "./replyAddress";

// What a send carries beside its text: the Cc and Bcc lines that hold something.
const filledLines = (copies) => Object.fromEntries(["cc", "bcc"]
  .map((name) => [name, (copies?.[name] || "").trim()]).filter(([, line]) => line));

// A draft and a scheduled email hold `files`; what was sent holds only their ids.
const fileIds = (email) => email?.files?.map(({ id }) => id) || email?.fileIds || [];

// Those lines, and its files.
export const filledCopies = (copies) => ({ ...filledLines(copies), ...(fileIds(copies).length && { fileIds: fileIds(copies) }) });

// The draft fields for a scheduled email taken back: none when it had no copies or files.
export const restoredCopies = ({ cc = "", bcc = "", files }) => (cc || bcc || files?.length
  ? { ...((cc || bcc) && { cc, bcc }), ...(files?.length && { files }) } : null);

const forwardId = (email) => email?.forward?.id || email?.forwardEmailId || null;

const filePrint = (email) => fileIds(email).slice().sort().join();

// Whether two emails go to the same extra people, however the lines are typed, with the same files and forwarded email.
export const sameCopies = (a, b) => forwardId(a) === forwardId(b) && filePrint(a) === filePrint(b) && ["cc", "bcc"].every((name) =>
  addressesIn(a?.[name]).sort().join() === addressesIn(b?.[name]).sort().join());

// The same comparison, for a stored fingerprint: nothing when an email has none of these.
export const copiesPrint = (email) => [...Object.entries(filledLines(email)).map(([name, line]) => `${name}:${addressesIn(line).sort().join()}`), forwardId(email), filePrint(email)].filter(Boolean);

// A reply's text and its Cc, Bcc and files go together.
export const withReply = (drafts, id, text, copies = null) => ({
  ...drafts, replies: { ...drafts.replies, [id]: text }, copies: { ...drafts.copies, [id]: copies || undefined },
});

// A new email needs someone to go to, words unless it forwards something, and no file still uploading.
export const composeReady = ({ to, body, forward }, uploads = []) => Boolean(to.trim() && (body.trim() || forward) && !uploads.length);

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
