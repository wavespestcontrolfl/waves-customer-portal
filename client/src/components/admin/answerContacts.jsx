/**
 * Phone numbers, emails and street addresses in an Ask answer, as links.
 * client/src/components/admin/answerContacts.jsx
 *
 * Each link acts for the person signed in (owner 2026-12-24): a number opens
 * the Call question and rings their own cell, an email opens their own Gmail,
 * an address opens directions from where they are. The words come from the
 * answer, so nothing here is saved or trusted: a call is always confirmed with
 * the number on screen.
 */
import CallBridgeLink from "./CallBridgeLink";
import { plainAddressDirectionsHref } from "../../lib/directionsHref";

export const ANSWER_LINK_STYLE = {
  color: "var(--waves-ocean, inherit)",
  textDecoration: "underline",
  textUnderlineOffset: 3,
  // A taller press area. Inline padding does not move the lines apart.
  paddingBlock: 6,
};

const EMAIL = String.raw`[\w.%+-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}`;
// Ten bare digits can be an ID, so a number needs its separators or a +1.
const PHONE = String.raw`(?<![\w+-])(?:\+1[2-9]\d{9}|(?:\+?1[-. ])?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[-. ])[2-9]\d{2}[-. ]\d{4})(?![\w-])`;
const STREET_TYPE = "Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Lane|Ln|Court|Ct|Circle|Cir|Boulevard|Blvd|Way|Place|Pl|Terrace|Ter|Trail|Trl|Parkway|Pkwy|Loop|Run|Cove|Cv|Glen|Highway|Hwy|Crossing|Xing|Point|Path|Pass|Square|Row|Bend";
const CITY = "Anna Maria|Bradenton Beach|Bradenton|Cortez|Ellenton|Englewood|Holmes Beach|Lakewood Ranch|Longboat Key|Myakka City|Nokomis|North Port|North Venice|Osprey|Palmetto|Parrish|Port Charlotte|Punta Gorda|Rotonda West|Sarasota|Siesta Key|Terra Ceia|Venice";
const DIRECTION = "North|South|East|West|NE|NW|SE|SW|N|S|E|W";
// Street words are capitalized, so "2 visits on the way" is not an address.
const ADDRESS = String.raw`(?<![\w$#/.-])\d{1,6} (?:[A-Z0-9][\w'.-]* ){1,4}(?:${STREET_TYPE})\b\.?(?: (?:${DIRECTION})\b)?`
  + String.raw`(?:,? (?:(?:Unit|Apt|Suite|Lot) |#)[A-Z0-9-]+\b)?(?:,? (?:${CITY})\b)?(?:,? (?:FL|Florida)\b)?(?: \d{5}\b)?`;

const CONTACT_RE = new RegExp(`(${EMAIL}|${PHONE}|${ADDRESS})`, "g");
const newTab = { target: "_blank", rel: "noopener noreferrer", style: ANSWER_LINK_STYLE };

function PhoneLink({ text, canCall }) {
  if (!canCall) return <a href={`tel:${text.replace(/[^\d+]/g, "")}`} style={ANSWER_LINK_STYLE}>{text}</a>;
  return <CallBridgeLink phone={text} ownCell style={ANSWER_LINK_STYLE}>{text}</CallBridgeLink>;
}

function contactLink(text, key, canCall) {
  if (text.includes("@")) {
    return <a key={key} href={`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(text)}`} {...newTab}>{text}</a>;
  }
  if (/[a-z]/i.test(text)) {
    const place = /\b(?:FL|Florida)\b/.test(text) ? text : `${text}, FL`;
    return <a key={key} href={plainAddressDirectionsHref(place)} {...newTab}>{text}</a>;
  }
  return <PhoneLink key={key} text={text} canCall={canCall} />;
}

// `canCall` false: a login the Waves call route refuses gets its phone's own dialer.
export function linkContacts(text, key, canCall = true) {
  const parts = text.split(CONTACT_RE);
  if (parts.length === 1) return text;
  return parts.map((part, i) => (i % 2 ? contactLink(part, `${key}-c${i}`, canCall) : part));
}
