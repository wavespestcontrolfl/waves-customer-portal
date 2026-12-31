// Brand logos for lead sources and channels on admin screens. Each mark takes
// the same `size` / `className` props as a lucide icon, so it can fill the same slot.
// Files: public/integrations (official vendor art, see its README) and the Waves cutout logo.
import googleAds from "../../assets/lead-sources/google-ads.png";
import googleBusiness from "../../assets/lead-sources/google-business-profile.png";
import chatgpt from "../../assets/lead-sources/chatgpt.png";
import copilot from "../../assets/lead-sources/copilot.png";
import { cn } from "../ui";
import { cardBrandLabel } from "../../lib/cardBrand";

function brandMark(src, tile) {
  return function BrandMark({ size = 16, className, "aria-label": label = "" }) {
    return <img src={src} alt={label} width={size} height={size} className={cn("shrink-0 object-contain", tile, className)} />;
  };
}

export const WavesMark = brandMark("/waves-logo-ui.png");
export const GmailMark = brandMark("/integrations/gmail.svg");
export const MapsMark = brandMark("/integrations/google-maps.svg");
export const PhoneMark = brandMark("/integrations/phone.svg"); // our own green phone tile, not vendor art
const GoogleMark = brandMark("/integrations/google.svg");
const GoogleAdsMark = brandMark(googleAds);
const GoogleBusinessMark = brandMark(googleBusiness);
const MetaMark = brandMark("/integrations/meta.svg");
const FacebookMark = brandMark("/integrations/facebook.ico");
const InstagramMark = brandMark("/integrations/instagram.webp");
const LinkedInMark = brandMark("/integrations/linkedin.png");
const PerplexityMark = brandMark("/integrations/perplexity.svg");
const GeminiMark = brandMark("/integrations/google-gemini.png");
const ClaudeMark = brandMark("/integrations/claude.svg");
const ChatGPTMark = brandMark(chatgpt, "rounded-xs bg-[white]"); // black art: needs the tile in dark mode

// lead-source-evidence.js kinds, the older customers.lead_source keys, then the
// ad platform, answer engine and social platform keys.
// Google has no separate Local Services logo: it uses the Google Ads mark.
const BY_KEY = {
  website: WavesMark,
  waves_website: WavesMark,
  domain_website: WavesMark,
  email: GmailMark,
  google: GoogleMark,
  google_ads: GoogleAdsMark,
  google_lsa: GoogleAdsMark,
  google_business: GoogleBusinessMark,
  meta_ads: MetaMark,
  facebook: FacebookMark,
  facebook_organic: FacebookMark,
  instagram: InstagramMark,
  chatgpt: ChatGPTMark,
  copilot: brandMark(copilot),
  perplexity: PerplexityMark,
  gemini: GeminiMark,
  claude: ClaudeMark,
  // AI model providers (server/config/models.js); gemini and perplexity are above.
  anthropic: ClaudeMark,
  openai: ChatGPTMark,
  google_ai_overview: GoogleMark,
  google_ai_mode: GoogleMark,
  gbp: GoogleBusinessMark,
  linkedin: LinkedInMark,
  youtube: brandMark("/integrations/youtube.svg"),
};

// Search, social and AI evidence names the provider in its detail or label.
const BY_PROVIDER = {
  Google: GoogleMark,
  Facebook: FacebookMark,
  Instagram: InstagramMark,
  LinkedIn: LinkedInMark,
  Perplexity: PerplexityMark,
  Gemini: GeminiMark,
  Claude: ClaudeMark,
};
const PROVIDER_FIELD = { organic_search: "detail", organic_social: "detail", other_ai: "label" };

/** The logo for a source, or null when it has none (offline, referral, unknown). */
export function sourceMark(source) {
  return BY_KEY[source.kind] || BY_PROVIDER[source[PROVIDER_FIELD[source.kind]]] || null;
}

/** The logo for a source key, or the `fallback` icon when it has none. */
export function SourceMark({ kind, fallback, ...props }) {
  const Mark = sourceMark({ kind }) || fallback;
  return <Mark {...props} />;
}

/** Text with its source logo in front, or the text alone when the key has no logo. */
export function SourceLabel({ kind, className, children }) {
  const Mark = sourceMark({ kind });
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      {Mark && <Mark size={18} />}
      <span className="min-w-0 self-baseline break-words">{children}</span>
    </span>
  );
}

const CARD_ART = { Visa: "visa", Mastercard: "mastercard", Amex: "amex", Discover: "discover" };

/** The network logo's address, or undefined for a network we have no logo for. */
export const cardArt = (brand) => {
  const art = CARD_ART[cardBrandLabel(brand)];
  return art && `/card-brands/${art}.svg`;
};

/** A saved card's text with its network logo in front, or the text alone for a bank account or another network. */
export function CardLabel({ brand, children }) {
  const art = cardArt(brand);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 align-middle">
      {art && <img src={art} alt="" width={28} height={18} className="shrink-0 rounded-xs" />}
      <span className="min-w-0 break-words">{children}</span>
    </span>
  );
}
