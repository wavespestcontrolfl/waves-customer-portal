// The stored codes of link work in staff words. What is saved and sent stays the code.
const sentence = (code) => {
  const text = String(code || "").replace(/_/g, " ").trim();
  return text && text[0].toUpperCase() + text.slice(1);
};
const WORDS = { haro: "HARO", signup_complete: "Completed", x_feed: "X" };

export const linkWord = (code) => WORDS[code] || sentence(code);
