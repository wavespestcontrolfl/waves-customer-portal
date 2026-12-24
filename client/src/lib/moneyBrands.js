// Which logo belongs to a payee on the money screens: a vendor's name, or the
// bank's own text ("WAWA 5123 TAMPA FL"). A known brand or nothing: people and
// unknown payees stay plain text. Vendors we buy products from are in brandLogos.js.
import { brandLogo } from "./brandLogos";
import chatgpt from "../assets/lead-sources/chatgpt.png";

const b = (file) => `/brands/${file}`;
const i = (file) => `/integrations/${file}`;

// [logo, how the bank or the name writes it]. A word that is also a person's name,
// a place or a plain word needs more around it ("chase card", "shell oil").
// First match wins, so Target Specialty comes before Target.
const PAYEES = [
  // Product vendors, as the bank writes them.
  [b("siteone.jpg"), /\bsite ?one\b/],
  [b("veseris.png"), /\bveseris\b/],
  [b("domyown.jpg"), /\bdo ?my ?own\b/],
  [b("solutions-pest-lawn.ico"), /\bsolutions (pest|stores)\b/],
  [b("ewing.ico"), /\bewing (irrigation|outdoor)\b/],
  [b("target-specialty.png"), /\btarget specialty\b/],
  [b("gemplers.png"), /\bgemplers\b/],
  [b("sticker-mule.png"), /\bsticker ?mule\b/],
  [i("aws.png"), /\baws\b|\bamazon web services\b/],
  [b("amazon.ico"), /\b(amazon|amzn)\b/],
  [b("walmart.ico"), /\b(walmart|wal-mart|wm supercenter)\b/],
  // Fuel and vehicle.
  [b("wawa.ico"), /\bwawa\b/],
  [b("racetrac.ico"), /\bracetrac\b/],
  [b("circle-k.ico"), /\bcircle k\b/],
  [b("7-eleven.ico"), /\b7-eleven\b/],
  [b("shell.svg"), /^shell$|\bshell (oil|service)\b/],
  [b("autozone.svg"), /\bautozone\b/],
  // Stores.
  [b("home-depot.ico"), /\bhome ?depot\b/],
  [b("lowes.ico"), /\blowe'?s\b/],
  [b("harbor-freight.ico"), /\bharbor freight\b/],
  [b("ace-hardware.ico"), /\bace hardware\b/],
  [b("costco.svg"), /\bcostco\b/],
  [b("sams-club.svg"), /\bsam'?s ?club\b/],
  [b("target.svg"), /^target$|\btarget (t-?)?\d|\btarget\.com\b/],
  [b("office-depot.ico"), /\boffice depot\b/],
  [b("staples.ico"), /^staples\b|\bstaples (inc|\d)/],
  // Shipping, phone and power.
  [b("ups.svg"), /^ups\b|\bthe ups store\b/],
  [b("usps.svg"), /\busps\b/],
  [b("fedex.svg"), /\bfedex\b/],
  [b("verizon.svg"), /\b(verizon|vzwrlss)\b/],
  [b("t-mobile.ico"), /\bt-mobile\b/],
  [b("att.svg"), /(^|\s)at&t\b/],
  [b("fpl.ico"), /\bfpl\b|\bflorida power (&|and) light\b/],
  // Software and advertising.
  [i("google-ads.svg"), /\bgoogle\W*ads/],
  [i("google.svg"), /\bgoogle\b/],
  [i("meta.svg"), /\b(facebk|facebook|meta ads|meta platforms)\b/],
  [chatgpt, /\b(openai|chatgpt)\b/],
  [i("claude.svg"), /\banthropic\b|\bclaude\.ai\b/],
  [i("perplexity.svg"), /\bperplexity\b/],
  [b("elevenlabs.svg"), /\belevenlabs\b/],
  [b("cursor.svg"), /^cursor($|[,.*]| ai\b| usage)/],
  [i("stripe.svg"), /\bstripe\b/],
  [i("twilio.png"), /\btwilio\b/],
  [i("sendgrid.png"), /\bsendgrid\b/],
  [i("railway.png"), /^railway($| corp|\*)|\brailway\.(app|com)\b/],
  [i("cloudflare.svg"), /\bcloudflare\b/],
  [i("github.svg"), /\bgithub\b/],
  [i("bouncie.png"), /\bbouncie\b/],
  [i("dataforseo.png"), /\bdataforseo\b/],
  [b("quickbooks.svg"), /\b(quickbooks|qbooks)\b/],
  [b("semrush.svg"), /\bsemrush\b/],
  [b("adobe.svg"), /\badobe\b/],
  [b("microsoft.svg"), /\bmicrosoft\b/],
  [b("dropbox.svg"), /\bdropbox\b/],
  [b("slack.svg"), /^slack($|[,.*]| technologies)/],
  [b("zoom.svg"), /^zoom($| video| communications)|\bzoom\.(us|com)\b/],
  [b("godaddy.svg"), /\bgodaddy\b/],
  [b("namecheap.svg"), /\bname-?cheap\b/],
  [b("mailchimp.svg"), /\bmailchimp\b/],
  [b("yelp.svg"), /\byelp\b/],
  [b("thumbtack.svg"), /\bthumbtack\b/],
  [b("fiverr.svg"), /\bfiverr\b/],
  [b("upwork.svg"), /\bupwork\b/],
  [b("uber.svg"), /\buber\b/],
  // Banks and cards. Last: a merchant named on the same line wins.
  [b("capital-one.png"), /\bcapital one\b/],
  [b("chase.svg"), /^chase$|\bchase (bank|card|credit|ink)\b|\bjp ?morgan chase\b/],
  [b("bank-of-america.svg"), /\bbank of america\b/],
  [b("wells-fargo.svg"), /\bwells fargo\b/],
  [b("american-express.svg"), /\b(american express|amex epayment)\b/],
  [b("paypal.svg"), /\bpaypal\b/],
];

// Money to or from a person: the name on the line is theirs, whatever it looks like.
const PERSON = /\b(zelle|venmo|cash app|check deposit|paycheck)\b/;

export function payeeLogo(text) {
  const line = String(text || "").toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
  if (!line || PERSON.test(line)) return null;
  return brandLogo({ name: line }) || PAYEES.find(([, pattern]) => pattern.test(line))?.[0] || null;
}
