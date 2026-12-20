// In `Pat <pat@…> (office)` only the part in brackets is an address: a name or a note can look like one too.
const addressesIn = (line) => (line || "").replace(/"[^"]*"|\([^()]*\)/g, "").split(",")
  .map((entry) => (entry.match(/<([^<>]+)>/)?.[1] ?? entry).trim().toLowerCase()).filter((address) => address.includes("@"));

// Who a reply goes to. Relayed mail (contact forms, lead marketplaces, ticketing) names the real
// person in Reply-To. Our own sent mail goes on to the people we wrote to; a mail we sent only to
// ourselves (a website form) is answered like incoming mail.
export function replyAddress(email) {
  const sentTo = email.label_ids?.includes("SENT") ? addressesIn(email.to_address) : [];
  const toOthers = sentTo.some((address) => address !== email.from_address?.toLowerCase());
  return toOthers ? email.to_address : email.reply_to || email.from_address;
}
