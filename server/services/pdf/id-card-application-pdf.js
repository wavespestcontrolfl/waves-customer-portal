/**
 * FDACS-13606 (Rev. 03/26), Application for Pest Control Employee-Identification Card, on the state's own PDF.
 *
 * The state form has no form fields, so each answer is drawn at a fixed place. The places belong to THIS revision: a new
 * revision is a new asset and a new check of every place below.
 *
 * Only what the staff record says is printed. The applicant's own statements stay blank for them to write: the date they
 * began pest control work, the employment statement (section VI), the background questions (section VII) and both
 * signatures. The licensee or certified operator signs that 5 days of field training are done (F.S. 482.091(3)).
 */
const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const { dateOnlyString } = require('../../utils/date-only');
const {
  WAVES_BUSINESS_NAME, WAVES_FDACS_LICENSE_NUMBER, WAVES_ADDRESS_LINE, WAVES_SUPPORT_PHONE_DISPLAY,
} = require('../../constants/business');

const TEMPLATE_PATH = path.join(__dirname, '..', '..', 'assets', 'forms', 'fdacs-13606-rev-0326.pdf');
const WAVES_COUNTY = 'Manatee';
const WAVES_EMAIL = 'contact@wavespestcontrol.com';
const FONT_SIZE = 10;
const MIN_FONT_SIZE = 6;
const SUFFIX_RE = /^(jr|sr|ii|iii|iv|v)\.?$/i;

// [page index, x, distance from the top of the page to the text baseline, width], in points.
const PLACES = {
  last: [1, 72, 126.5, 172], first: [1, 252, 126.5, 104], middle: [1, 360, 126.5, 140], suffix: [1, 504, 126.5, 34],
  birthMonth: [1, 196, 139, 16], birthDay: [1, 230, 139, 16], birthYear: [1, 262, 139, 40],
  street: [1, 72, 203, 460], city: [1, 104, 219, 234], state: [1, 376, 219, 46], zip: [1, 478, 219, 58],
  phone: [1, 184, 281, 200], email: [1, 192, 400, 340], workEmail: [1, 150, 422, 380], technician: [1, 191.8, 615.8, 4],
  employer: [2, 152, 82, 380], license: [2, 132, 102, 200], workStreet: [2, 72, 153, 460], workCity: [2, 104, 170, 234],
  workState: [2, 376, 170, 46], workZip: [2, 478, 170, 58], workCounty: [2, 112, 192, 200],
  workPhone: [2, 72, 236.5, 150], workMail: [2, 232, 236.5, 300],
  printName: [3, 132, 667, 310], printPhone: [3, 484, 667, 84],
};

// "First Middle Last Jr." in the form's four boxes. One word is a first name.
function nameParts(fullName) {
  const words = String(fullName || '').replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  const suffix = words.length > 2 && SUFFIX_RE.test(words.at(-1)) ? words.pop() : '';
  const [first = '', ...rest] = words;
  const last = rest.pop() || '';
  return { first, middle: rest.join(' '), last, suffix };
}

// "123 Main St, Bradenton, FL 34211, USA" in the form's boxes. An address in another shape prints whole on the street line.
function addressParts(address) {
  const text = String(address || '').trim().replace(/,?\s*(USA|United States)$/i, '');
  const match = /^(.+),\s*([^,]+),\s*([A-Za-z]{2})\.?,?\s+(\d{5}(?:-\d{4})?)$/.exec(text);
  return match
    ? { street: match[1], city: match[2], state: match[3].toUpperCase(), zip: match[4] }
    : { street: text, city: '', state: '', zip: '' };
}

function idCardApplicationValues(tech) {
  const legalName = String(tech.applicator_printed_name || '').trim() || String(tech.name || '').trim();
  const [birthYear = '', birthMonth = '', birthDay = ''] = (dateOnlyString(tech.dob) || '').split('-');
  const work = addressParts(WAVES_ADDRESS_LINE);
  return {
    ...nameParts(legalName),
    birthYear, birthMonth, birthDay,
    ...addressParts(tech.address),
    phone: tech.phone,
    email: tech.email,
    workEmail: tech.google_email,
    technician: tech.role === 'technician' ? 'X' : '',
    employer: WAVES_BUSINESS_NAME,
    license: WAVES_FDACS_LICENSE_NUMBER,
    workStreet: work.street, workCity: work.city, workState: work.state, workZip: work.zip,
    workCounty: WAVES_COUNTY, workPhone: WAVES_SUPPORT_PHONE_DISPLAY, workMail: WAVES_EMAIL,
    printName: legalName,
    printPhone: tech.phone,
  };
}

async function buildIdCardApplicationPdf(tech) {
  const pdf = await PDFDocument.load(fs.readFileSync(TEMPLATE_PATH));
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const printable = new Set(font.getCharacterSet());
  const pages = pdf.getPages();
  for (const [key, value] of Object.entries(idCardApplicationValues(tech))) {
    // Accents print; a character the font lacks is left out.
    const text = [...String(value || '').normalize('NFC')].filter((char) => printable.has(char.codePointAt(0))).join('').trim();
    if (!text) continue;
    const [page, x, fromTop, width] = PLACES[key];
    const size = Math.max(MIN_FONT_SIZE, Math.min(FONT_SIZE, (FONT_SIZE * width) / font.widthOfTextAtSize(text, FONT_SIZE)));
    pages[page].drawText(text, { x, y: pages[page].getHeight() - fromTop, size, font });
  }
  return Buffer.from(await pdf.save());
}

module.exports = { nameParts, addressParts, idCardApplicationValues, buildIdCardApplicationPdf };
