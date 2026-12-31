// The link inside a Zelle QR code. A bank app reads who to pay from it; Zelle has no field for an amount or a memo.
// Only an email or one plain US number: guessing at anything else could send the money to someone else.
function zelleToken(recipient) {
  const text = String(recipient ?? '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return text;
  // Only the marks people write in a US number come out. A plus sign stays, so a number from another country is refused.
  const number = /^(?:\+?1)?([2-9]\d{2}[2-9]\d{6})$/.exec(text.replace(/[\s().-]/g, ''));
  if (!number) throw new Error('The Zelle recipient is not an email or a US phone number');
  return number[1];
}

export function zelleQrLink(recipient) {
  const token = zelleToken(recipient);
  const data = btoa(JSON.stringify({ name: 'WAVES PEST CONTROL', action: 'payment', token }));
  return `https://enroll.zellepay.com/qr-codes?data=${encodeURIComponent(data)}`;
}
