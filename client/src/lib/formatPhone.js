// "(941) 555-0100" for a US number; anything else stays as it was typed.
export function formatPhone(raw) {
  const text = String(raw || '').trim();
  const ten = text.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : text;
}
