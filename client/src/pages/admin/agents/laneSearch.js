// The Agents lists' search: every word typed must be somewhere in a lane's
// searchable text (its name, what it does, its area, the models it runs on).
// Returns a test for one lane's list of text parts; missing parts are skipped.
export function wordsMatcher(query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return (parts) => {
    const text = parts.filter(Boolean).join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  };
}
