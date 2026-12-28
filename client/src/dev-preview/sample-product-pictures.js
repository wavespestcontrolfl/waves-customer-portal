// The catalog's own pictures on the Complete service sample pages, so a screenshot shows what staff see.
// The names match server/services/product-thumbs.js.
const FILES = import.meta.glob('../../../server/assets/product-thumbs/*.webp', { eager: true, query: '?url', import: 'default' });
const PICTURE = {
  'Merit 2F': 'merit-2f', 'Heritage G': 'heritage-g', 'Chelated Iron Plus': 'lesco-chelated-iron-plus',
  'Palm Special 8-2-12': 'lesco-8-2-12-100-poly-plus-opti-kieserite', 'SuffOil-X': 'suffoil-x',
  'Termidor SC': 'termidor-sc', 'Termidor Foam': 'termidor-foam', 'Bora-Care': 'bora-care',
  'Suspend Polyzone': 'suspend-polyzone', 'Tekko Pro IGR': 'tekko-pro', 'Summit Mosquito Dunk Tablets': 'mosquito-dunks',
  'LESCO Crosscheck Plus': 'lesco-crosscheck-plus', 'Taurus SC': 'taurus-sc', 'Atticus Antapex WSG': 'antapex-wsg',
  'LESCO 90/10 Nonionic Surfactant': 'lesco-90-10-nonionic-surfactant', 'Celsius WG': 'celsius-wg', 'Headway G': 'headway-g',
  'Primo Maxx': 'primo-maxx', 'Prodiamine 65 WDG': 'prodiamine-65-wdg', 'Dismiss NXT': 'dismiss-nxt', 'Torque SC': 'torque-sc',
  'LESCO 24-0-11 75% PolyPlus OPTI': 'lesco-polyplus-opti-bag', 'Arena 50 WDG': 'arena-50-wdg', 'Artavia 2 SC (Azoxy)': 'artavia-2-sc',
  Velista: 'velista', 'Dylox 6.2 G Granular Insecticide': 'dylox-6-2', 'Certainty Turf Herbicide': 'certainty',
  'Gentrol IGR': 'gentrol-igr', 'Advion Evolution Cockroach Gel Bait': 'advion-evolution', 'Advion Ant Gel': 'advion-ant-bait-gel',
};

export function servePictures(products) {
  const photos = Object.fromEntries(products.flatMap(({ id, name }) => (PICTURE[name] ? [[id, FILES[`../../../server/assets/product-thumbs/${PICTURE[name]}.webp`]]] : [])));
  const next = window.fetch;
  window.fetch = (url, options) => (String(url).includes('/admin/inventory/photos')
    ? Promise.resolve(new Response(JSON.stringify({ photos }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    : next(url, options));
}
