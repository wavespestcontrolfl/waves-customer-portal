// A plain refusal in the sender's own words ("I don't want these texts", "remove my information from your
// database") works the same as STOP (owner 2026-12-30: "Yes, treat plain refusals like STOP").
//
// The WHOLE message must be one of these, give or take a greeting or a thank-you. Never match part of a message: a
// broader matcher was reviewed five times and each time silenced someone who had not refused ("My wife said, I
// don't want these texts"). Other wording stays with the office. To cover a new message, add it here whole.
const REFUSALS = new Set([
  ...['texts', 'these texts', 'your texts', 'any texts', 'more texts', 'any more texts', 'to get texts', 'to get these texts',
    'to receive texts', 'to receive these texts', 'to be texted', 'to be contacted', 'you to text me', 'you texting me',
    'you to contact me', 'you contacting me'].map((what) => `i dont want ${what}`),
  ...['texts', 'these texts', 'any texts', 'more texts', 'any more texts'].flatMap((what) => [`dont send me ${what}`, `stop sending me ${what}`]),
  'stop sending texts', 'stop sending these texts', 'stop these texts', 'stop the texts', 'stop contacting me', 'stop bothering me',
  'leave me alone', 'lose my number', 'opt me out', 'opt me out of texts', 'opt me out of these texts', 'i want to opt out of texts', 'i want to opt out of these texts',
  ...['me', 'my number', 'my information', 'my info'].flatMap((what) => [`remove ${what} from your database`, `remove ${what} from your system`]),
]);

const BEFORE = /^(?:(?:hi|hello|hey|please|pls) )+/;
const AFTER = /(?: (?:please|pls|thanks|thank you|any ?more|again|from you))+$/;

/** The refusal the whole message makes, or null. */
function matchPlainRefusal(body) {
  const said = String(body || '').toLowerCase()
    .replace(/[\u2018\u2019]/g, "'").replace(/\bdo not\b|\bdon't\b/g, 'dont')
    .replace(/[.,!\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]/gu, ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/\b(?:text messages|messages)\b/g, 'texts');
  const bare = said.replace(BEFORE, '').replace(AFTER, '');
  return REFUSALS.has(bare) ? bare : null;
}

module.exports = { matchPlainRefusal };
