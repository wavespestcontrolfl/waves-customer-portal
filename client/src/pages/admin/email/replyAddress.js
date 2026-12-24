// In `Pat <pat@…> (office)` only the part in brackets is an address: a name or a note can look like one too.
export const addressesIn = (line) => (line || "").replace(/"[^"]*"|\([^()]*\)/g, "").split(/[,;]/)
  .map((entry) => (entry.match(/<([^<>]+)>/)?.[1] ?? entry).trim().toLowerCase()).filter((address) => address.includes("@"));

const isSent = (email) => Boolean(email.label_ids?.includes("SENT"));
const sentToOthers = (email) => addressesIn(email.to_address).some((address) => address !== email.from_address?.toLowerCase());

// Mail that went out from us. A website form is mailed from our address to itself, so it came in.
// Older sent mail can be saved without its recipients; it still went out.
export const wentOut = (email) => isSent(email) && (sentToOthers(email) || addressesIn(email.to_address).length === 0);

// Who a reply goes to. Relayed mail (contact forms, lead marketplaces, ticketing) names the real
// person in Reply-To. Our own sent mail goes on to the people we wrote to; a mail we sent only to
// ourselves (a website form) is answered like incoming mail.
export function replyAddress(email) {
  return isSent(email) && sentToOthers(email) ? email.to_address : email.reply_to || email.from_address;
}

// What an email's reply waits on: words of ours still unsent, or the draft the email agent made for it.
export const draftNote = (email, replies) => (replies[email.id] ? "Draft" : email.draft_ready && "Draft ready");

// The Cc line of Reply all: everyone else on the email, never us or the person the reply already goes to.
export function everyoneElse(email, ourAddress) {
  const covered = new Set([...addressesIn(replyAddress(email)), ourAddress?.toLowerCase(), isSent(email) && email.from_address?.toLowerCase()]);
  return [...new Set([email.to_address, email.cc_address].flatMap(addressesIn))].filter((address) => !covered.has(address)).join(", ");
}
