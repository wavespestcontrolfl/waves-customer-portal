// Which logo belongs to the company that makes a product, a machine or a sprinkler timer.
// Matched at the start of the text, so a product name that opens with its maker works too
// ("LESCO Crosscheck Plus"). No match means no logo.
const MAKERS = [
  ["albaugh.ico", /^(albaugh|prime source)\b/], // Prime Source is Albaugh's own division
  ["alligare.png", /^alligare\b/],
  ["aquatrols.jpg", /^aquatrols\b/],
  ["arborjet.png", /^arborjet\b/],
  ["atticus.png", /^atticus\b/],
  ["basf.png", /^basf\b/],
  ["bg-equipment.jpg", /^b ?& ?g\b/],
  ["brandt.png", /^brandt\b/],
  ["carlisle.png", /^sparta\b/], // Carlisle's own brush line
  ["classen.jpg", /^classen\b/],
  ["control-solutions.ico", /^(control solutions|csi)\b/],
  ["corteva.ico", /^corteva\b/],
  ["costco.svg", /^kirkland signature\b/], // Costco's own brand
  ["drexel.png", /^drexel\b/],
  ["echo.png", /^echo\b(?!.*\breplacement\b)/], // straps that only fit an Echo are not Echo's
  ["ecolawn.jpg", /^eco ?lawn\b/],
  ["envu.png", /^(bayer \/ )?envu\b/],
  ["espoma.jpg", /^espoma\b/],
  ["flowzone.jpg", /^flow ?zone\b/],
  ["fmc.png", /^fmc\b/],
  ["ford.svg", /^ford\b/],
  ["gharda.png", /^gharda\b/],
  ["gowan.jpg", /^gowan\b/],
  ["grandpa-gus.png", /^grandpa gus\b/],
  ["hannay.jpg", /^hannay\b/],
  ["honda.svg", /^honda\b/],
  ["hunter.jpg", /^hunter( industries)?$/],
  ["hydretain.jpg", /^hydretain\b/],
  ["jt-eaton.png", /^j\.? ?t\.? eaton\b/],
  ["mgk.png", /^mgk\b/],
  ["nufarm.jpg", /^nufarm\b/],
  ["ohp.ico", /^ohp\b/],
  ["orbit.jpg", /^orbit\b/],
  ["quali-pro.png", /^quali-?pro\b/],
  ["quest-products.png", /^quest products\b/],
  ["rachio.png", /^rachio\b/],
  ["rain-bird.ico", /^rain ?bird\b/],
  ["red-devil.png", /^red devil\b/],
  ["roundup.png", /^(bayer \/ )?roundup\b/],
  ["sepro.png", /^sepro\b/],
  ["siteone.jpg", /^lesco\b/], // SiteOne's own brand
  ["southern-ag.png", /^southern ag(ricultural)?\b/],
  ["sumitomo.png", /^sumitomo\b/],
  ["syngenta.png", /^syngenta\b/],
  ["tcp-global.png", /^tcp global\b/],
  ["udor.jpg", /^udor\b/],
  ["utopia.png", /^utopia\b/],
  ["valent.png", /^valent\b/],
  ["walmart.ico", /^great value\b/], // Walmart's own brand
  ["workpro.png", /^workpro\b/],
  ["zoecon.svg", /^zoecon\b/],
];

export function makerLogo(text) {
  const name = String(text || "").toLowerCase().replace(/\s+/g, " ").trim();
  const match = MAKERS.find(([, pattern]) => pattern.test(name));
  return match ? `/brands/${match[0]}` : null;
}
