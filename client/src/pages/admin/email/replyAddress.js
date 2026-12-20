// Who a reply goes to. Relayed mail (contact forms, lead marketplaces, ticketing) names the real
// person in Reply-To. Our own sent mail goes on to the people we wrote to; a mail we sent only to
// ourselves (a website form) is answered like incoming mail.
export function replyAddress(email) {
  const sentTo = (email.label_ids?.includes("SENT") && email.to_address?.match(/[^\s<>,"]+@[^\s<>,"]+/g)) || [];
  const toOthers = sentTo.some((address) => address.toLowerCase() !== email.from_address?.toLowerCase());
  return toOthers ? email.to_address : email.reply_to || email.from_address;
}
