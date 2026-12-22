// Which logo belongs to the company that makes a product, a machine or a sprinkler timer.
// Matched at the start of the text, so a product name that opens with its maker works too
// ("LESCO Crosscheck Plus"). No match means no logo: the name stays plain text.
const MAKERS = [
  ["arborjet.png", /^arborjet\b/],
  ["atticus.png", /^atticus\b/],
  ["basf.png", /^basf\b/],
  ["brandt.png", /^brandt\b/],
  ["control-solutions.ico", /^control solutions\b/],
  ["ecolawn.jpg", /^eco ?lawn\b/],
  ["envu.png", /^(bayer \/ )?envu\b/],
  ["flowzone.jpg", /^flow ?zone\b/],
  ["fmc.png", /^fmc\b/],
  ["ford.svg", /^ford\b/],
  ["honda.svg", /^honda\b/],
  ["mgk.png", /^mgk\b/],
  ["nufarm.jpg", /^nufarm\b/],
  ["rachio.png", /^rachio\b/],
  ["rain-bird.ico", /^rain ?bird\b/],
  ["siteone.jpg", /^lesco\b/], // SiteOne's own brand
  ["syngenta.png", /^syngenta\b/],
];

export function makerLogo(text) {
  const name = String(text || "").toLowerCase().replace(/\s+/g, " ").trim();
  const match = MAKERS.find(([, pattern]) => pattern.test(name));
  return match ? `/brands/${match[0]}` : null;
}
