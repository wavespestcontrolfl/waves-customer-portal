// A catalog active_ingredient ("Sulfentrazone 60% + Metsulfuron 6%") as its parts, each without its strength and
// whatever follows it: ["Sulfentrazone", "Metsulfuron"]. Every part keeps its own name, so a mixed product is never
// shortened to its first active.
function activeNamesWithoutStrength(value) {
  return String(value || '')
    .split(/\s*\+\s*/)
    .map((part) => part.replace(/\s*\d+(?:\.\d+)?\s*%.*$/, '').trim())
    .filter(Boolean);
}

module.exports = { activeNamesWithoutStrength };
