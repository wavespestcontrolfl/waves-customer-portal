// Our own product pictures for the customer's report (owner 2026-12-30), cut out of server/assets/product-images so the
// card's color shows through. Never a shop photo, and never another product's picture: no match shows the name alone.
import arena from '../assets/report-products/arena-50-wdg.webp';
import celsius from '../assets/report-products/celsius-wg.webp';
import lescoBag from '../assets/report-products/lesco-fertilizer-bag.webp';
import scion from '../assets/report-products/scion.webp';
import taurus from '../assets/report-products/taurus-sc.webp';
import tekko from '../assets/report-products/tekko-pro.webp';
import trelona from '../assets/report-products/trelona-station.webp';

const PICTURES = [
  [arena, /^arena 50 wdg$/i],
  [celsius, /^celsius wg$/i],
  // The bag says turf fertilizer: not a palm fertilizer, a liquid, or one with a weed killer in it.
  [lescoBag, /^lesco (?!.*(palm|herbicide|pre-emergent|post-emergent)).*\bturf(grass)? granular\b/i],
  [scion, /^scion( insecticide)?$/i],
  [taurus, /^taurus sc$/i],
  [tekko, /^tekko pro( igr)?$/i],
  [trelona, /^trelona (atbs bait station|compressed termite bait cartridges)$/i],
];

export function reportProductPicture(name) {
  const text = String(name || '').trim();
  return PICTURES.find(([, pattern]) => pattern.test(text))?.[0] || null;
}
