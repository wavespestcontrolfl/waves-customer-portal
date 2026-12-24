// Which logo belongs to the company that makes a product, a machine or a sprinkler timer.
// Matched at the start of the text, so a product name that opens with its maker works too
// ("LESCO Crosscheck Plus"). No match means no logo.
const MAKERS = [
  ["aquatrols.jpg", /^aquatrols\b/],
  ["arborjet.png", /^arborjet\b/],
  ["atticus.png", /^atticus\b/],
  ["basf.png", /^basf\b/],
  ["bg-equipment.jpg", /^b ?& ?g\b/],
  ["brandt.png", /^brandt\b/],
  ["classen.jpg", /^classen\b/],
  ["control-solutions.ico", /^control solutions\b/],
  ["ecolawn.jpg", /^eco ?lawn\b/],
  ["envu.png", /^(bayer \/ )?envu\b/],
  ["espoma.jpg", /^espoma\b/],
  ["flowzone.jpg", /^flow ?zone\b/],
  ["fmc.png", /^fmc\b/],
  ["ford.svg", /^ford\b/],
  ["gowan.jpg", /^gowan\b/],
  ["hannay.jpg", /^hannay\b/],
  ["honda.svg", /^honda\b/],
  ["hunter.jpg", /^hunter( industries)?$/],
  ["hydretain.jpg", /^hydretain\b/],
  ["mgk.png", /^mgk\b/],
  ["nufarm.jpg", /^nufarm\b/],
  ["ohp.ico", /^ohp\b/],
  ["orbit.jpg", /^orbit\b/],
  ["quali-pro.png", /^quali-?pro\b/],
  ["rachio.png", /^rachio\b/],
  ["rain-bird.ico", /^rain ?bird\b/],
  ["siteone.jpg", /^lesco\b/], // SiteOne's own brand
  ["southern-ag.png", /^southern ag(ricultural)?\b/],
  ["syngenta.png", /^syngenta\b/],
  ["udor.jpg", /^udor\b/],
  ["valent.png", /^valent\b/],
];

export function makerLogo(text) {
  const name = String(text || "").toLowerCase().replace(/\s+/g, " ").trim();
  const match = MAKERS.find(([, pattern]) => pattern.test(name));
  return match ? `/brands/${match[0]}` : null;
}
