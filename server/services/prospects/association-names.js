'use strict';

/**
 * Which property owner is an association, and when two spellings are the same one. County rolls and the state's condo
 * file write one association many ways ("THE OAKS HOMEOWNERS ASSN INC", "Oaks Home Owners Association"). Pure.
 */

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

// County rolls cut and misspell it (ASSOCIAT, ASSOCATION), so ASSO, ASSOC, ASSOS and ASSOI words count; ASSOCIATES is a company (NOT_ONE).
// Hoa is also a person's name, so HOA and POA count only on a name that is a company.
const ASSOCIATION = /\b(?:ASSO(?:[CSI]\w*)?|ASSN|ASSC|HOME\W*OWNER|(?:HOME|PROPERTY|LOT|UNIT|CONDO|CONDOMINIUM|HOUSE|VILLA)\W*OWNERS)\b|\b(?:HOA|POA)\b.*\b(?:INC|CORP)\b/;
const DISTRICT = /\bCOMMUNITY\s+DEV\w*\s+DIST/;
const CONDO = /\bCONDO/;
// Companies, people and clubs whose name only looks like one.
const NOT_ONE = /\b(?:ASSOCIATES|LLC|LLP|LLLP|LTD|CHURCH|BAPTIST|MINISTR\w*|SCHOOL|BANK|CREDIT|SAVINGS|MORTGAGE|CONFERENCE|BUILD|WATER ASSO\w*|VETERANS|YMCA|CHRISTIAN|PARENT|HUMANE|REALTORS?|TRUST|TRUSTEES?|HOSPITAL|FIREFIGHTERS?|MASONIC|HABITAT|ROTARY|LESSOR|BROS|LIFE ESTATE|ET ?AL)\b/;
// Nobody lives in these: storage, offices, marinas.
const NO_HOMES = /\b(?:STORAGE|COMMERCE|COMMERCIAL|PROFESSIONAL|OFFICES?|CORPORATE|INDUSTRIAL|BUSINESS|MEDICAL|DENTAL|MARINA|WAREHOUSES?|BOAT|DOCKS?|DOCKOMINIUM|HANGARS?|AIRPARK|PLAZA|RV)\b/;

// 'condo', 'hoa', 'district', or null when this owner is not a community.
function kindOf(rawName) {
  const name = clean(rawName).toUpperCase();
  if (DISTRICT.test(name)) return 'district';
  if (!ASSOCIATION.test(name) || NOT_ONE.test(name) || NO_HOMES.test(name)) return null;
  return CONDO.test(name) ? 'condo' : 'hoa';
}

const SAME_WORDS = [
  [/[^A-Z0-9 ]/g, ' '],
  [/\b(?:THE|INC|INCORPORATED|CORP|OF|AT|FLORIDA|FL|NOT FOR PROFIT|NON ?PROFIT|NFP)\b/g, ' '],
  [/\b(?:(?:HOME|PROPERTY|LOT|UNIT) ?)?OWNERS?(?: S)?\b|\b(?:HOA|POA)\b/g, 'OWN'],
  [/\b(?:ASSO\w*|ASSN|ASSC)\b/g, ' '],
  [/\bCONDOMINIUMS?\b|\bCONDOS\b/g, 'CONDO'],
  [/\b(?:SECTION|SECT)\b/g, 'SEC'],
  [/\s+/g, ' '],
];

const nameKey = (name) => SAME_WORDS.reduce((text, [from, to]) => text.replace(from, to), clean(name).toUpperCase()).trim();

const DIRECTION = /^(?:N|S|E|W|NE|NW|SE|SW|NORTH|SOUTH|EAST|WEST)$/;

// One mail drop: the house number, the first word of the street and the ZIP, because one office is written with and
// without its suite and as Pkwy or Parkway. A PO box is its number.
function mailKey({ street, zip }) {
  const words = clean(street).toUpperCase().replace(/\bP\.? ?O\.?\s*BOX\b/, 'POBOX').replace(/[^A-Z0-9 ]/g, ' ').split(' ').filter(Boolean);
  const five = (clean(zip).match(/^\d{5}/) || [])[0];
  const at = words.findIndex((word) => word === 'POBOX' || /^\d+$/.test(word));
  if (at < 0 || !five) return null;
  const next = words.slice(at + 1).find((word) => !DIRECTION.test(word));
  return next ? `${words[at]} ${next}|${five}` : null;
}

module.exports = { clean, kindOf, nameKey, mailKey };
