// Who a reply goes to. Relayed mail (contact forms, lead marketplaces, ticketing) names the real
// person in Reply-To. Our own sent mail goes on to the person we wrote to, never back to ourselves.
export function replyAddress(email) {
  if (email.label_ids?.includes("SENT") && email.to_address) return email.to_address;
  return email.reply_to || email.from_address;
}
