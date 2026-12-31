// Which logo belongs to a payee on the money screens: a vendor's name, or the
// bank's own text ("WAWA 5123 TAMPA FL"). A known brand or nothing: people and
// unknown payees stay plain text. Vendors we buy products from are in brandLogos.js.
import { brandLogo } from "./brandLogos";
import chatgpt from "../assets/lead-sources/chatgpt.png";

const b = (file) => `/brands/${file}`;
const i = (file) => `/integrations/${file}`;

const BANKS = [
  [b("ally.png"), /^ally$|\bally (bank|financial|paymt)\b/],
  [b("capital-one.png"), /\bcapital one\b/],
  [b("chase.svg"), /^chase$|\bchase (bank|card|credit|ink)\b|\bjp ?morgan chase\b/],
  [b("bank-of-america.svg"), /\bbank of america\b/],
  [b("wells-fargo.svg"), /\bwells fargo\b/],
  // The full bank name: the short one is also a person, a place, a stadium or a plain word.
  [b("charles-schwab.png"), /\bcharles schwab (bank\b|&)/],
  [b("td-bank.png"), /\btd bank\b/],
  [b("truist.png"), /^truist$|\btruist bank\b/],
  [b("pnc.png"), /^pnc$|\bpnc bank\b(?! arts)/],
  [b("regions.png"), /\bregions bank\b/],
  [b("fifth-third.png"), /\bfifth third bank\b(?! stadium)/],
  [b("suncoast.png"), /\bsuncoast credit union\b(?! arena)/],
  [b("usaa.png"), /\busaa\b/],
  [b("navy-federal.png"), /\bnavy federal credit union\b/],
  [b("sofi.png"), /\bsofi bank\b/],
  [b("huntington.png"), /\bhuntington national bank\b/],
  [b("publix-credit-union.png"), /\bpublix employees fed/],
  [b("clearview.png"), /\bclearview federal credit union\b/],
  [b("commercial-savings-bank.png"), /^(the )?commercial (&|and) savings bank($| of millersburg)/],
];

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
  [b("racetrac.ico"), /\bracetrac/],
  [b("circle-k.ico"), /\bcircle ?k\b/],
  [b("7-eleven.ico"), /\b7-eleven\b/],
  [b("shell.svg"), /^shell$|\bshell (oil|service\b)|\bshell ?(\*|\.\.|\d)/],
  [b("speedway.ico"), /\bspeedway\b(?! (ave|blvd|dr|ln|rd|st)\b)/],
  [b("sunoco.png"), /\bsunoco\b/],
  [b("exxon.ico"), /\bexxon/],
  [b("sunpass.ico"), /\bsunpass\b/],
  [b("etrailer.png"), /\betrailer\b/],
  [b("lyft.png"), /\blyft\b/],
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
  [b("sprayer-depot.png"), /\bsprayer ?depot\b/],
  [b("northern-tool.png"), /\bnorthern tool\b/],
  [b("west-marine.png"), /\bwest marine\b/],
  [b("best-buy.ico"), /\bbest ?buy\b/],
  [b("publix.png"), /\bpublix\b(?! employees fed)/],
  [b("aldi.png"), /^aldi$|\baldi (inc|\d)/],
  [b("culvers.ico"), /\bculver'?s (bradenton|of|\d)|^culver'?s$/],
  [b("jiffy.jpg"), /\bjiffy\.?com\b/],
  // Shipping, phone and power.
  [b("pirate-ship.png"), /\bpirate ?ship\b/],
  [b("spectrum.png"), /^spectrum$|\bspectrum (mobile|\d)/],
  [b("peace-river.png"), /\bpeace river electric\b/],
  [b("manatee-county.png"), /^manatee county$|\bmanatee county (utilit|gov|tax)/],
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
  [chatgpt, /\b(openai|chatgpt)/],
  [i("claude.svg"), /\banthropic\b|\bclaude\.ai\b/],
  [i("perplexity.svg"), /\bperplexity\b/],
  [b("elevenlabs.svg"), /\belevenlabs\b/],
  [b("cursor.svg"), /^cursor($|[,.*]| ai\b| usage)/],
  [i("stripe.svg"), /\bstripe\b/],
  [i("twilio.png"), /\btwilio\b/],
  [i("sendgrid.png"), /\bsendgrid\b/],
  [i("railway.png"), /^railway($| corp|\*)|\brailway\.(app|com)\b/],
  [i("cloudflare.svg"), /\bcloudflare/],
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
  [b("fiverr.svg"), /\bfiverr/],
  [b("upwork.svg"), /\bupwork\b/],
  [b("uber.svg"), /\buber\b/],
  [b("zernio.png"), /\bzernio\b/],
  [b("canva.png"), /\bcanva\b/],
  [b("shutterstock.png"), /\bshutterstock\b/],
  [b("rawpixel.png"), /\brawpixel\b/],
  [b("webflow.png"), /\bwebflow\b/],
  [b("lovable.png"), /^lovable($|\W)/],
  [b("whitespark.png"), /\bwhitespark\b/],
  [b("indeed.ico"), /^indeed$|\bindeed (jobs|inc)\b|\bindeed\.com\b/],
  [b("x.png"), /\bx corp\b/],
  // Banks and cards. Last: a merchant named on the same line wins.
  ...BANKS,
  [b("paddle.png"), /^paddle$|\bpaddle(\.| ?(com|net|invoice)\b)/],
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

// A customer's own bank, from the name Stripe gives ("JPMORGAN CHASE BANK, NA"). Only banks: "Helena Community Credit
// Union" is not the vendor Helena.
export function bankLogo(name) {
  const line = String(name || "").toLowerCase();
  return BANKS.find(([, pattern]) => pattern.test(line))?.[0] || null;
}

// The bank's name as people write it: "SUNCOAST CREDIT UNION" is Suncoast Credit Union, "PNC BANK, N.A." is PNC Bank.
export function bankLabel(name) {
  const plain = String(name || "").replace(/,?\s+(n\.?\s?a\.?|national association)$/i, "").trim();
  if (plain !== plain.toUpperCase()) return plain;
  return plain.replace(/[A-Z]+/g, (word) => {
    if (/^(OF|AND|THE)$/.test(word)) return word.toLowerCase();
    return word.length <= 3 || word === "USAA" ? word : word[0] + word.slice(1).toLowerCase();
  });
}
