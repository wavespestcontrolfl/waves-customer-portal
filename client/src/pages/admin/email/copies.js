import { addressesIn } from "./replyAddress";

// The Cc and Bcc a send carries: only the lines that hold something.
export const filledCopies = (copies) => Object.fromEntries(["cc", "bcc"]
  .map((name) => [name, (copies?.[name] || "").trim()]).filter(([, line]) => line));

// The draft fields for a scheduled email taken back: none when it had no copies.
export const restoredCopies = ({ cc = "", bcc = "" }) => (cc || bcc ? { cc, bcc } : null);

// Whether two emails go to the same extra people, however the lines are typed.
export const sameCopies = (a, b) => ["cc", "bcc"].every((name) =>
  addressesIn(a?.[name]).sort().join() === addressesIn(b?.[name]).sort().join());

// The same comparison, for a stored fingerprint: nothing when an email has no copies.
export const copiesPrint = (email) => Object.entries(filledCopies(email)).map(([name, line]) => `${name}:${addressesIn(line).sort().join()}`);

// A reply's text and its Cc and Bcc go together.
export const withReply = (drafts, id, text, copies = null) => ({
  ...drafts, replies: { ...drafts.replies, [id]: text }, copies: { ...drafts.copies, [id]: copies || undefined },
});
