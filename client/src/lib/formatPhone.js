// "(941) 555-0100" for a US number; anything else stays as it was typed.
// A number with a plus sign is a US one only when +1 and ten digits follow.
export function formatPhone(raw) {
  const text = String(raw || '').trim();
  const digits = text.replace(/\D/g, '');
  const ten = /^1\d{10}$/.test(digits) ? digits.slice(1) : digits;
  if (ten.length !== 10 || (text.startsWith('+') && ten === digits)) return text;
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}
