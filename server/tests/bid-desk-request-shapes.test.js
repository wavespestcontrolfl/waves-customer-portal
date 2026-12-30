// The 12 bid requests Waves received from May to December 2026, as shapes. Each was checked against the Bid Desk on 2026-12-30;
// five were filed late or not at all. Every name, address, project and number below is invented; only the way each
// request is written (sender, subject style, where the ask sits, what is attached) copies the real one.
// What each attached file is read into is covered in bid-draft-files.test.js, and what each one's quote holds in
// bid-draft-quote.test.js.
const { detectBidEmail, parseBidEmail } = require('../services/bid-desk/detector');

const mail = (from_address, subject, body, over = {}) => ({
  id: 'e-1', gmail_thread_id: 't-1', from_address, subject, body_text: [].concat(body).join('\n'), body_html: null,
  provider_verified: true, provider_verified_strict: true, ...over,
});
const files = (email) => { const { bid, source, kind } = detectBidEmail(email); return [bid, source, kind]; };

const SHAPES = [
  ['a city quote request: only the PDF and the body say so', 'gov_email', mail('buyer@samplecity.gov', 'PR31-04 Mole Cricket Application',
    ['Good afternoon,', 'Attached you will find a Request for Quotes for Mole Cricket Application (PR31-04).', 'The deadline to submit a quote is 2 p.m. on Tuesday, September 15, 2026.'])],
  ['a builder with three PDFs and one-time termite work', 'email_subject', mail('estimating@sample-gas.example', 'Request for Quote - Termite Treatment - Sample CNG Station',
    'Please see the attached drawings and scope.')],
  ['a Procore invite with no files', 'procore', mail('notifications@procoretech.com', 'Bid Invite: Sample Cove Apartments',
    ['Pat Sample from Fixture Homes has invited you to bid on project Sample Cove Apartments (0001).', 'Project Name Sample Cove Apartments', 'Bid Form Name Pest Control'])],
  ['a hotel on BuildingConnected with no files', 'buildingconnected', mail('team@buildingconnected.com', 'Bid Invite: Sample Studios - New Construction Project',
    ['Pat Sample from Fixture Build Co has invited you to bid on Sample Studios: Termite Control', 'Bid Due: October 5, 2026'])],
  ['its sister hotel, asked for as a second project', 'buildingconnected', mail('team@buildingconnected.com', 'This is part of a 2-hotel combo bid! - Sample Suites',
    ['Pat Sample of Fixture Build Co sent your company a message about Sample Suites: Termite Control', 'Bid Due: October 5, 2026'])],
  ['an HOA whose whole ask is in the email, with only a lot map attached', 'email_subject', mail('cam@sample-mgmt.example', 'Request for Proposal \u2013 HOA Fertilization & Weed Control Services',
    ['We are requesting a proposal for 185 homes.', 'Six fertilizer visits and spot weed control. A lot map is attached.'])],
  ['a bank with a Word scope and an Excel list of offices', 'email_subject', mail('facilities@sample-fm.example', 'Sample Exterminators - Request for Quote Sample Bank Pest Control Services',
    'The scope of work and the site list are attached.')],
  ['a manager with last year\u2019s contract as the scope', 'email_subject', mail('assistant@sample-assoc.example', 'Sample Master in Parrish - Pest Control Proposal Request',
    ['Good Morning,', 'We would like an estimate/ proposal for commercial pest control services for the common areas for next year.', 'Attached is a contract of a pest control company service offerings we previously received.'])],
  ['a contractor asking for a pre-pour treatment', 'email_subject', mail('engineer@sample-gc.example', 'Pre-Pour Termiticide Treatment \u2013 New Construction, 100 Sample Rd, Bradenton, FL',
    ['We\u2019re a general contractor with a new construction project.', 'We need a licensed pest-control contractor to perform a full pre-pour liquid termiticide soil treatment beneath the slab.'])],
  ['a property company looking for a vendor', 'email_subject', mail('procurement@sample-masters.example', 'PEST CONTROL VENDOR NEEDED - Parrish, Manatee County, FL',
    ['I found your information online.', 'Sample Masters is looking for a reliable, qualified Pest Control Vendor that services the Parrish area.'])],
  ['an estimator with a restaurant remodel, from a personal address', 'email_subject', mail('sample.bids@gmail.com', 'Bid Request - Sample Burger Remodel - Termite / Pest Control - Quotes due Tue 12/29',
    'Please quote the attached.')],
];

describe('the 12 requests we received reach Bids', () => {
  // The twelfth, a federal base with its scope in Word, never came by email: bid-desk-sam-gov.db.test.js files it.
  test.each(SHAPES)('%s', (_name, source, email) => expect(files(email)).toEqual([true, source, 'invite']));

  test('a city\u2019s reminder and its addenda carry the number that joins them, however the subject is written', () => {
    const key = parseBidEmail(SHAPES[0][2]).group_key;
    expect(key).toBeTruthy();
    for (const [subject, kind] of [['Reminder: PR31-04 Mole Cricket Application', 'reminder'], ['Addendum #1 - PR31-04 Mole Cricket Application', 'addendum'],
      ['PR31-04 Mole Cricket Application addendum', 'addendum'], ['Addendum 2 to PR 31-04', 'addendum']]) {
      const email = mail('other.buyer@samplecity.gov', subject, 'This was originally sent with the Request for Quotes - Mole Cricket Application.');
      expect(files(email)).toEqual([true, 'gov_email', kind]);
      expect(parseBidEmail(email)).toMatchObject({ group_key: key, due_at: null });
    }
  });

  test.each([
    ['another number at the same city', { subject: 'Addendum - PR31-05 Mole Cricket Application' }],
    ['the same number at another city', { from_address: 'buyer@othercity.gov' }],
    ['a forged sender', { provider_verified_strict: false }],
    ['a portal that mails for many agencies', { from_address: 'notice@demandstar.com' }],
  ])('%s joins nothing by number', (_name, over) => {
    const key = parseBidEmail(SHAPES[0][2]).group_key;
    expect(parseBidEmail({ ...SHAPES[0][2], ...over }).group_key).not.toBe(key);
  });
});

test.each(['I found you on Google.', 'Pat Sample, County Commission', 'Pat Sample, VP Marketing', 'This is an investment property.'])(
  'a real request is not taken for a sales pitch: %s', (words) => {
    expect(detectBidEmail(mail('office@sample-hoa.example', 'Pest control', ['We need a pest control vendor. Please send us a quote.', words])).bid).toBe(true);
  },
);

describe('mail that is not a request stays out of Bids', () => {
  const ASK = 'We need a licensed pest control company to treat our building. Please send us a quote.';
  test.each([
    ['a homeowner asking for a quote', mail('homeowner@gmail.com', 'Pest control for my house', ASK)],
    ['a lead site passing on a customer', mail('do-not-reply@leads.example', 'Customer S. S. needs Pest Control Services in Sarasota, FL', ASK)],
    ['our own reply in the thread', mail('contact@wavespestcontrol.com', 'Re: Pest control', ASK)],
    ['a bid site\u2019s own mail, unverified', mail('team@buildingconnected.com', 'Sample Landscape Set', ASK, { provider_verified: false })],
    ['a seller of calls', mail('sam@sample-media.example', 'Pest control quote requests',
      'I have property managers looking for a pest control company. We help pest control companies get those calls straight from Google.')],
    ['a seller who wants one company in town', mail('sam@sample-media.example', 'Exterminator in Venice',
      'We are looking for a pest control company in Venice to send our exclusive leads to.')],
    ['a seller who says customers are looking', mail('sam@sample-web.example', 'Pest control website',
      'A homeowner who is looking for a pest control provider cannot see your prices.')],
    ['a trade magazine', mail('news@sample-trade.example', 'Month-end close for pest control, in half the time', 'Read how three companies did it.')],
    ['a thank-you above the quote request it answers', mail('owner@sample-shop.example', 'Re: Pest control', ['Thanks, all set!', 'On Tue, Dec 1, 2026 at 9:00 AM Sample <a@b.example> wrote:', ASK])],
    ['an ask for work we do not name in the subject', mail('office@sample-shop.example', 'Office supplies', ASK)],
  ])('%s', (_name, email) => expect(detectBidEmail(email).bid).toBe(false));
});
