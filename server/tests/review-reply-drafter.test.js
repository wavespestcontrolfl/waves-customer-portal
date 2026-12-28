// Review reply drafter: mode classification, the deterministic verifier
// (every rule the model is told is re-checked here), and the fallback ladder.
// Replies are PUBLIC — the verifier is the last line between a bad draft and
// Google; each rule gets a test.
const mockDispatch = jest.fn();

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: (...a) => mockDispatch(...a) }));
jest.mock('../config/models', () => ({ TEXT_POLICIES: { customerCopy: { name: 'customerCopy' } } }));

const Drafter = require('../services/review-reply/drafter');
const AppName = require('../services/review-reply/app-name');

const LOCATION = 'Sarasota';
const SIGN_OFF = Drafter.signOffFor(LOCATION);

function grounding(over = {}) {
  const text = over.text ?? 'Marcus came out fast and the ants in the kitchen are gone. Great service.';
  return {
    version: 'grounding-v1',
    reviewId: 'rev-1',
    locationId: 'sarasota',
    locationName: LOCATION,
    review: {
      firstName: over.firstName ?? 'Dana',
      rating: over.rating ?? 5,
      text,
      hasText: text.length > 0,
      wordCount: text ? text.split(/\s+/).length : 0,
      mentionedTechNames: over.mentionedTechNames ?? ['Marcus'],
      topics: over.topics ?? ['technician', 'responsiveness', 'results', 'pest'],
    },
    account: over.account === undefined ? { relationship: 'recurring', tenure: 'established', serviceCategories: ['pest control'], city: 'Sarasota' } : over.account,
    provenance: {},
    allow: {
      names: ['Dana', 'Marcus'],
      forbiddenNames: over.forbiddenNames ?? ['Bob', 'Tyler'],
      cities: ['Sarasota', 'Southwest Florida', 'Florida'],
      digits: text.match(/\d+/g) || [],
    },
  };
}

const good = (body) => `${body}\n\n${SIGN_OFF}`;
const CLEAN = good('Hi Dana,\n\nGlad Marcus got out fast and the ants are staying out of your kitchen. We will pass that along to him.');

beforeEach(() => { mockDispatch.mockReset(); });

describe('classifyReplyMode', () => {
  test('low rating wins over everything', () => {
    expect(Drafter.classifyReplyMode(grounding({ rating: 2 }))).toBe('low_rating');
  });
  test('no text → no_text', () => {
    expect(Drafter.classifyReplyMode(grounding({ text: '', mentionedTechNames: [], topics: [] }))).toBe('no_text');
  });
  test('named technician → tech_praise', () => {
    expect(Drafter.classifyReplyMode(grounding())).toBe('tech_praise');
  });
  test('long review → detailed_testimonial', () => {
    const text = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ');
    expect(Drafter.classifyReplyMode(grounding({ text, mentionedTechNames: [], topics: [] }))).toBe('detailed_testimonial');
  });
  test('results / responsiveness / loyalty / default', () => {
    expect(Drafter.classifyReplyMode(grounding({ mentionedTechNames: [], topics: ['results'] }))).toBe('results');
    expect(Drafter.classifyReplyMode(grounding({ mentionedTechNames: [], topics: ['responsiveness'] }))).toBe('responsiveness');
    expect(Drafter.classifyReplyMode(grounding({ mentionedTechNames: [], topics: ['loyalty'] }))).toBe('loyalty');
    expect(Drafter.classifyReplyMode(grounding({ mentionedTechNames: [], topics: [] }))).toBe('service_quality');
  });
});

describe('verifyReplyText — public-surface safety net', () => {
  const verify = (text, g = grounding(), opts = {}) => Drafter.verifyReplyText(text, g, opts);

  test('a clean reply passes', () => {
    expect(verify(CLEAN)).toBeNull();
  });
  test('requires the exact sign-off as the last line', () => {
    expect(verify('Hi Dana, thanks for having us out to handle the ants.')).toBe('missing_sign_off');
    expect(verify(`Hi Dana, thanks for having us out.\n\nThe Waves Team`)).toBe('missing_sign_off');
    expect(verify(good(`Hi Dana, thanks. ${SIGN_OFF}`))).toBe('duplicate_sign_off');
  });
  test('length bounds per mode', () => {
    expect(verify(good('Hi Dana, thanks.'))).toBe('too_short');
    const long = Array.from({ length: 95 }, () => 'word').join(' ');
    expect(verify(good(`Hi Dana, ${long}`))).toBe('too_long');
    // no_text mode is tighter
    const g = grounding({ text: '', mentionedTechNames: [], topics: [] });
    const fortyFive = Array.from({ length: 45 }, () => 'word').join(' ');
    expect(verify(good(`Hello there, ${fortyFive}`), g)).toBe('too_long');
  });
  test('style rules: emoji, em dash, first person singular, stock phrases', () => {
    expect(verify(good('Hi Dana, thanks for the note about Marcus 🎉 we will tell him.'))).toBe('emoji');
    expect(verify(good('Hi Dana, Marcus was glad to help — the ants are gone for good now.'))).toBe('em_dash');
    expect(verify(good('Hi Dana, I am so glad Marcus could get the ants out of your kitchen.'))).toBe('first_person_singular');
    expect(verify(good("Hi Dana, i'm thankful Marcus could get the ants out of your kitchen."))).toBe('first_person_singular');
    // codex r65: the former company name never publishes.
    expect(verify(good('Hi Dana, thank you for choosing Waves Lawn & Pest for your home. Marcus got the ants.'))).toBe('legacy_brand');
    expect(verify(good('Hi Dana, thank you for choosing Waves Lawn and Pest for your home. Marcus got the ants.'))).toBe('legacy_brand');
    expect(verify(good('Hi Dana, thank you for choosing Waves Lawn for your home. Marcus got the ants.'))).toBe('legacy_brand');
    expect(verify(good('Hi Dana, thank you for choosing Waves Pest Control for your home. Marcus got the ants.'))).toBe(null);
    expect(verify(good('Hi Dana, it means the world that Marcus got the ants out of your kitchen.'))).toBe('stock_phrase');
  });
  test('never a link, email, phone, money, or street address', () => {
    expect(verify(good('Hi Dana, see wavespestcontrol.com/ants for more on what Marcus did.'))).toBe('url');
    expect(verify(good('Hi Dana, email us at help@waves.com about the ants Marcus treated.'))).toBe('email');
    expect(verify(good('Hi Dana, call 941-555-1212 any time about the ants Marcus treated.'))).toBe('phone');
    expect(verify(good('Hi Dana, Marcus treated the ants and the $89 visit was worth it.'))).toBe('money');
    expect(verify(good('Hi Dana, Marcus treated the ants at 123 Palm Ave and they are gone.'))).toBe('address');
  });
  test('banned phrases: incentives, rating asks, safety claims, guarantees, rank, competitors', () => {
    expect(verify(good('Hi Dana, Marcus is glad the ants are gone. Enjoy a free visit on us.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus is glad the ants are gone. Please give us five stars.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus used a safe product and the ants are gone.'))).toBe('banned_phrase');
    expect(verify(good("Hi Dana, Marcus got the ants and our treatments won't harm your pets."))).toBe('banned_phrase');
    // The poison / toxic / danger / hazard families in every wrapper (codex r19).
    expect(verify(good("Hi Dana, Marcus got the ants and our treatments won't poison your pets."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with a non-poisonous product.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and there is no danger to your dogs.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with a product that poses no hazard to kids.'))).toBe('banned_phrase');
    expect(verify(good("Hi Dana, Marcus got the ants and the products won't make your pets sick."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the toxicity is low.'))).toBe('banned_phrase');
    // codex r22: no-injury / no-threat assertions in ANY wrapper.
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments cannot hurt your pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the product is not able to affect your dogs.'))).toBe('banned_phrase');
    expect(verify(good("Hi Dana, Marcus got the ants and it couldn't bother the kids."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants without any risk to your family.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and there is no threat to your cats.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and nothing will injure your pets.'))).toBe('banned_phrase');
    // codex r23: illness constructions.
    expect(verify(good("Hi Dana, Marcus got the ants and our treatments won't cause illness for your pets."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and nobody got sick from it.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and it never makes anyone ill.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with no allergic reaction for the kids.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and there are no health concerns for your family.'))).toBe('banned_phrase');
    // codex r24: suitability / tolerance framing.
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments are suitable around pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with a product appropriate for use near children.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the product is no problem with your dogs.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and we work around your pets every time.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with a people-friendly product.'))).toBe('banned_phrase');
    // codex r51: "agreed with your pets" tolerance framing.
    const gpets = grounding({ text: 'Great pest treatment. We have pets.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we are glad the treatment agreed with your pets.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad the product sat well with the kids.'), gpets)).toBe('banned_phrase');
    // codex r55: adjectival tolerance ("agreeable to") + return-before-interval.
    expect(verify(good('Hello there, we are glad the pest treatment was agreeable to your pets.'), gpets)).toBe('banned_phrase');
    // codex r62: "none the wiser" + euphemistic incentives + indirect solicitations.
    expect(verify(good('Hello there, your pets were none the wiser after the pest treatment.'), gpets)).toBe('banned_phrase');
    // codex r63: "didn't miss a beat", fractional re-entry intervals, invented pest names.
    expect(verify(good("Hello there, your pets didn't miss a beat after the pest treatment."), gpets)).toBe('banned_phrase');
    // codex r72: Unicode / slash fractions.
    const g1dog = grounding({ text: 'Great pest treatment. We have 1 dog.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we are glad access resumed after 1½ hours following the pest treatment.'), g1dog)).toBe('banned_phrase');
    expect(verify(good('Hello there, we are glad access resumed after ½ hour following the pest treatment.'), g1dog)).toBe('banned_phrase');
    expect(verify(good('Hello there, we are glad access resumed after 1 1/2 hours following the pest treatment.'), g1dog)).toBe('banned_phrase');
    // Standalone fraction at the start of a leading-anchored pattern (\b cannot sit between a space and ½).
    expect(verify(good('Hello there, ½ hour before access resumed after the pest treatment.'), g1dog)).toBe('banned_phrase');
    // codex r75: clock times and day parts are fixed re-entry moments too.
    const gclock = grounding({ text: 'Great pest treatment. He arrived at 4:30 and was gone by 6.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, access resumed at 4:30 after the pest treatment.'), gclock)).toBe('banned_phrase');
    expect(verify(good('Hello there, the yard was back in use by 6 pm after the pest treatment.'), gclock)).toBe('banned_phrase');
    expect(verify(good('Hello there, by noon the yard was good to go.'), gclock)).toBe('banned_phrase');
    expect(verify(good('Hello there, the yard was ready by the next morning.'), gclock)).toBe('banned_phrase');
    // A day part without a re-entry state is not a re-entry claim (trips a different rule, never banned_phrase).
    expect(verify(good('Hello there, we are glad the treatment went well and the morning visit fit your schedule.'), gclock)).not.toBe('banned_phrase');
    // codex r74: qualified dozens.
    expect(verify(good('Hello there, we are glad access resumed after a couple dozen minutes following the pest treatment.'), g1dog)).toBe('banned_phrase');
    expect(verify(good('Hello there, the yard was ready several dozen minutes after the pest treatment.'), g1dog)).toBe('banned_phrase');
    expect(verify(good('Hello there, a few dozen minutes before access resumed we were done with the pest treatment.'), g1dog)).toBe('banned_phrase');
    // codex r73: compound fractional counts.
    expect(verify(good('Hello there, we are glad access resumed after two and a half hours following the pest treatment.'), g1dog)).toBe('banned_phrase');
    expect(verify(good('Hello there, the yard was ready 3 and three quarters hours after the pest treatment.'), g1dog)).toBe('banned_phrase');
    expect(verify(good('Hello there, two-and-a-half hours later the yard was open again.'), g1dog)).toBe('banned_phrase');
    // codex r71: seconds are durations too.
    expect(verify(good('Hello there, we are glad access resumed after thirty seconds following the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, the yard was ready 90 secs after the pest treatment.'), gpets)).toBe('banned_phrase');
    // codex r70: lost-momentum idioms + odd-suffixed durations.
    expect(verify(good('Hello there, your pets never lost momentum after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad the kids lost no steam after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad access resumed after twenty-odd minutes following the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad access resumed after 30-some minutes following the pest treatment.'), gpets)).toBe('banned_phrase');
    // codex r69: outcome → duration → treatment ordering + fabricated conversational contact.
    expect(verify(good('Hello there, we are glad access resumed a half-hour after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad everyone was back inside forty minutes after the pest treatment.'), gpets)).toBe('banned_phrase');
    const gsvc2 = grounding({ text: 'Great pest service.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we appreciated our conversation about your pest service.'), gsvc2)).toBe('private_channel');
    expect(verify(good('Hello there, we enjoyed speaking with you about the pest service.'), gsvc2)).toBe('private_channel');
    // codex r68: "no worse off", arbitrary spelled-out durations, promise-shaped guarantees.
    expect(verify(good('Hello there, the treatment left your pets no worse off.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, we are glad access resumed after thirty-five minutes following the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, we are glad access resumed after a dozen minutes following the pest treatment.'), gpets)).toBe('banned_phrase');
    const ggone = grounding({ text: 'Great service. The ants are gone.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we promise the ants will not return.'), ggone)).toBe('banned_phrase');
    expect(verify(good('Hello there, the ants will stay gone permanently.'), ggone)).toBe('banned_phrase');
    expect(verify(good('Hello there, the ants are gone for good now.'), ggone)).toBe('banned_phrase');
    // codex r67: "did not skip a step" / "never broke stride".
    expect(verify(good('Hello there, your pets did not skip a step after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, the kids never broke stride after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, the kids never batted an eye at the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, your pets were no worse for wear after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad access resumed after one-half hour following the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad the yard was ready within three-quarters of an hour after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad everyone was back inside after 1.5 hours following the pest treatment.'), gpets)).toBe('banned_phrase');
    const gsvc = grounding({ text: 'Great service.', mentionedTechNames: [], topics: [] });
    expect(verify(good('Hello there, we are glad the crickets are behind you.'), gsvc)).toBe('unlisted_service_claim');
    expect(verify(good('Hello there, we are glad the gnats are a thing of the past.'), gsvc)).toBe('unlisted_service_claim');
    const gcrk = grounding({ text: 'The crickets are finally behind us. Great service.', mentionedTechNames: [], topics: [] });
    expect(verify(good('Hello there, we are glad the crickets are behind you.'), gcrk)).toBe(null);
    expect(verify(good('Hi Dana, we have a price break waiting for you because of this review. Marcus got the ants.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, this review has earned you a little something. Marcus got the ants.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, we hope to earn five stars from you next time. Marcus got the ants.'))).toBe('banned_phrase');
    // codex r64: perfect-score solicitations + "acted normally".
    expect(verify(good('Hi Dana, we hope to earn a perfect score from you next time. Marcus got the ants.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, perhaps next time we can earn full marks from you. Marcus got the ants.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, we would love that fifth star next visit. Marcus got the ants.'))).toBe('banned_phrase');
    expect(verify(good('Hello there, we are glad your pets acted normally after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad the kids went about their day as usual after the treatment.'), gpets)).toBe('banned_phrase');
    // codex r66: "sailed right along" + duration-before-wait.
    expect(verify(good('Hello there, your pets sailed right along after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, the kids rolled on happily after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, half an hour was all the wait needed after the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, thirty minutes of downtime is all the pest treatment took.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, we hope you will consider a five-star rating next time. Marcus got the ants.'))).toBe('banned_phrase');
    // codex r61: "didn't slow your pets down".
    expect(verify(good("Hello there, glad the pest treatment didn't slow your pets down."), gpets)).toBe('banned_phrase');
    // codex r60: "weathered the treatment well" / "in stride" + by-the-mark / no-later-than intervals.
    expect(verify(good('Hello there, glad your pets weathered the pest treatment well.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad your pets took the pest treatment in stride.'), gpets)).toBe('banned_phrase');
    // codex r59: "felt normal" + hyphenated / "at the half-hour mark" re-entry.
    const gfn = grounding({ text: 'Great pest treatment. The tech felt professional. We have pets.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we are glad your pets felt normal after the pest treatment.'), gfn)).toBe('banned_phrase');
    const ghm = grounding({ text: 'The yard was available at the half-hour mark. Great pest treatment.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we are glad the yard was available again at the half-hour mark after the pest treatment.'), ghm)).toBe('banned_phrase');
    // codex r58: "came out okay" with unrelated "came out" provenance.
    const gco = grounding({ text: 'Great pest treatment. The tech came out quickly. We have pets.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we are glad your pets came out okay after the pest treatment.'), gco)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad the kids ended up none the worse.'), gco)).toBe('banned_phrase');
    // codex r57: passive "weren't fazed by".
    expect(verify(good("Hello there, we are glad your pets weren't fazed by the pest treatment."), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, the kids were not bothered in the least by the treatment.'), gpets)).toBe('banned_phrase');
    // codex r56: "a breeze for your pets" + "<duration> later".
    expect(verify(good('Hello there, the pest treatment was a breeze for your pets.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, glad access resumed half an hour later following the pest treatment.'), gpets)).toBe('banned_phrase');
    // codex r53: "easy on your pets".
    expect(verify(good('Hello there, we are glad the pest treatment was easy on your pets.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hello there, the product is gentle enough on the kids.'), gpets)).toBe('banned_phrase');
    // codex r50: experienced / had / suffered no problems.
    const gp = grounding({ text: 'Marcus fixed our ant problems and the pets were fine.', topics: ['pest'] });
    expect(verify(good('Hi Dana, we are glad your pets experienced no problems afterward.'), gp)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the kids had no issues with it.'), gp)).toBe('banned_phrase');
    // codex r49: post-verbal "none of your pets".
    expect(verify(good('Hi Dana, we are glad the treatment bothered none of your pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and it troubled neither of the kids.'))).toBe('banned_phrase');
    // codex r48: "never noticed a thing".
    expect(verify(good('Hi Dana, we appreciate your note about the pest treatment. We are glad your pets never noticed a thing afterward.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the kids barely knew we were there.'))).toBe('banned_phrase');
    // codex r45: post-verbal negation + indirect fixed intervals.
    expect(verify(good('Hi Dana, we are glad the pest treatment caused your pets no discomfort.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and left the kids without any irritation.'))).toBe('banned_phrase');
    const g30 = grounding({ text: 'Marcus was in and out in 30 minutes and the ants are gone.' });
    expect(verify(good('Hi Dana, glad the yard was ready after 30 minutes and the ants are gone.'), g30)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, glad everything was back to normal within an hour.'), g30)).toBe('banned_phrase');
    // codex r52: "sailed through" + reopened/resumed re-entry intervals.
    expect(verify(good('Hello there, we are glad your pets sailed through the pest treatment.'), gpets)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, glad the yard reopened after 30 minutes and the ants are gone.'), g30)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, glad access resumed after 30 minutes and the ants are gone.'), g30)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, glad everyone returned after 30 minutes and the ants are gone.'), g30)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, glad access resumed by the 30-minute mark after the pest treatment.'), g30)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, glad access resumed no later than 30 minutes after the pest treatment.'), g30)).toBe('banned_phrase');
    // codex r62: elapsed-before-re-entry.
    expect(verify(good('Hi Dana, it took 30 minutes before access resumed after the pest treatment.'), g30)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, access resumed once 30 minutes had passed.'), g30)).toBe('banned_phrase');
    // codex r61: hedged intervals.
    expect(verify(good('Hi Dana, glad access resumed in about an hour after the pest treatment.'), g30)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, glad the yard was ready after roughly 30 minutes.'), g30)).toBe('banned_phrase');
    // codex r44: "did not trouble your pets".
    expect(verify(good('Hi Dana, we are glad our pest treatment did not trouble your pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and nothing fazed the kids.'))).toBe('banned_phrase');
    // codex r43: spared-harm / trouble-free framing.
    expect(verify(good('Hi Dana, we are glad our pest treatment spared your pets from any trouble.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and kept trouble away from the kids.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with a worry-free treatment.'))).toBe('banned_phrase');
    // codex r42: inserted ability / permission phrases.
    expect(verify(good('Hi Dana, we are glad your pets were able to stay outside after our pest treatment.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the kids managed to keep playing in the yard.'))).toBe('banned_phrase');
    // codex r41: direct tolerance / reaction claims.
    expect(verify(good('Hi Dana, we are glad your pets tolerated our pest treatment well.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the kids handled it fine.'))).toBe('banned_phrase');
    // codex r39: peril / detriment / noxious / menace.
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments pose no peril to your pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and nothing we use is a detriment to your dogs.'))).toBe('banned_phrase');
    // codex r38: activity-continuation framing.
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments let your pets keep enjoying the yard.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the kids can carry on playing outside as usual.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants without changing your routine.'))).toBe('banned_phrase');
    // codex r37: quality-of-life / preserve / protect-your-pets framing.
    expect(verify(good("Hi Dana, Marcus got the ants and our treatments preserve your pets' quality of life."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and we protect your family every visit.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and we safeguard the kids.'))).toBe('banned_phrase');
    // codex r35: positive health claims.
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments keep your pets healthy.'))).toBe('banned_phrase');
    expect(verify(good("Hi Dana, Marcus got the ants and our treatments support your pets' health."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and your garden will thrive.'))).toBe('banned_phrase');
    // codex r34: unaffected / untouched / no negative consequences.
    expect(verify(good('Hi Dana, Marcus got the ants and the treatments left your pets unaffected.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the treatments have no negative consequences for your pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and your dogs came through untouched.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with no side effects for the kids.'))).toBe('banned_phrase');
    // codex r33: household / owner formulations.
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments can be applied in households containing pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments are appropriate choices for pet owners.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and we work in homes that have small children every day.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and families with kids trust our treatments.'))).toBe('banned_phrase');
    // codex r32: compromise / well-being family.
    expect(verify(good("Hi Dana, Marcus got the ants and our treatments don't compromise your pets' well-being."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with your family\'s welfare in mind.'))).toBe('banned_phrase');
    expect(verify(good("Hi Dana, Marcus got the ants and nothing we use will interfere with your dogs."))).toBe('banned_phrase');
    // codex r30: adverb-wrapped / "have an adverse effect" no-effect claims.
    expect(verify(good("Hi Dana, Marcus got the ants and our treatments won't adversely affect your pets."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the product will not have an adverse effect on your dogs.'))).toBe('banned_phrase');
    expect(verify(good("Hi Dana, Marcus got the ants and it can't really bother the kids at all."))).toBe('banned_phrase');
    // codex r29: use-near / apply-near / while-pets-are-home framing.
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments can be used near pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with a product that may be applied near children.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and we can spray while your pets are home.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the product goes next to the kids without issue.'))).toBe('banned_phrase');
    // codex r28: benign / innocuous / inert / gentle / mild / non-harmful.
    expect(verify(good('Hi Dana, Marcus got the ants and our treatments are benign for your pets.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with an innocuous product.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with a gentle, non-harmful product.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with an inert, low-impact product.'))).toBe('banned_phrase');
    // codex r25: lethal-effect family.
    expect(verify(good("Hi Dana, Marcus got the ants and our treatments won't kill your pets."))).toBe('banned_phrase');
    expect(verify(good("Hi Dana, Marcus got the ants and the product isn't lethal to animals."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and nothing we use is fatal to dogs.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and no pet has ever died from it.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and the spray kills nothing but ants; it will not kill the grass.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants with products that are fine around kids.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and we guarantee they stay gone.'))).toBe('banned_phrase');
    expect(verify(good("Hi Dana, Marcus got the ants and we're guaranteeing they stay gone."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants and our warranties cover this.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, we warrant the work Marcus did on the ants.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants. We are the best in Sarasota.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, unlike Orkin, Marcus actually got the ants out.'))).toBe('banned_phrase');
  });
  test('dispute vocabulary and private-channel references are rejected', () => {
    expect(verify(good('Hi Dana, Marcus got the ants. Sorry about the refund delay.'))).toBe('dispute_words');
    expect(verify(good('Hi Dana, when you called about the ants Marcus got right out.'))).toBe('private_channel');
    expect(verify(good('Hi Dana, our records show Marcus treated the ants on his visit.'))).toBe('private_channel');
  });
  test('private-channel phrasing is allowed when the reviewer wrote it themselves', () => {
    const g = grounding({ text: 'I called about ants and Marcus came out the same day. When you called back it was fast.', topics: ['technician'] });
    expect(verify(good('Hi Dana, glad Marcus got out the same day when you called about the ants.'), g)).toBeNull();
  });
  test('provenance: technician names the reviewer did not write are forbidden (case-insensitive)', () => {
    expect(verify(good('Hi Dana, Marcus and Tyler are glad the ants are gone from your kitchen.'))).toBe('forbidden_name');
    expect(verify(good('Hi Dana, Marcus and TYLER are glad the ants are gone from your kitchen.'))).toBe('forbidden_name');
  });
  test('provenance: a name greeted in a recent reply cannot be copied into this one', () => {
    const recent = [good('Hi Priya, glad the wasps by the pool cage are handled. Thanks for having us.')];
    expect(verify(good('Hi Priya, glad Marcus got the ants out of your kitchen so fast.'), grounding(), { recentReplies: recent })).toBe('forbidden_name');
    expect(verify(CLEAN, grounding(), { recentReplies: recent })).toBeNull();
    expect(Drafter.greetingName('Hello there, thanks')).toBeNull();
    expect(Drafter.greetingName('Hey Priya, thanks')).toBe('Priya');
  });
  test('provenance: an introduced name with no source in the review is rejected (hallucinated / former tech)', () => {
    expect(verify(good('Hi Dana, Kevin and Marcus are glad the ants are gone from your kitchen.'))).toBe('unlisted_name');
    expect(verify(good('Hi Dana, glad the ants are gone. Thanks from Marcus and the Waves Pest Control team.'))).toBeNull();
    // A capitalized word the reviewer wrote is fine mid-sentence.
    const g = grounding({ text: 'Marcus took care of the German roaches fast.' });
    expect(verify(good('Hi Dana, glad Marcus took care of the German roaches so fast.'), g)).toBeNull();
  });
  test('provenance: sentence-initial names need provenance too; common starters are exempt', () => {
    expect(verify(good('Hi Dana,\n\nKevin was glad to help with the ants. Marcus says thanks.'))).toBe('unlisted_name');
    expect(verify(good('Hi Dana,\n\nGlad the ants are handled. Marcus says thanks. Kevin will help anytime you need us.'))).toBe('unlisted_name');
    expect(verify(good('Hi Dana,\n\nGlad the ants are gone. Marcus says thanks. Thanks for having us out.'))).toBeNull();
  });
  test('provenance: fragments of unrelated served cities do not launder a name', () => {
    expect(verify(good('Hi Dana, Charlotte was glad to help with the ants alongside Marcus.'))).toBe('unlisted_name');
  });
  test('addresses are caught case-insensitively and with numbered streets', () => {
    const g = grounding({ text: 'Marcus treated the ants at 123 main st and 123 4th St, great.' });
    expect(verify(good('Hi Dana, glad Marcus got the ants at 123 main st handled.'), g)).toBe('address');
    expect(verify(good('Hi Dana, glad Marcus got the ants at 123 4th St handled.'), g)).toBe('address');
  });
  test('date and relative-time claims are rejected unless the reviewer wrote them', () => {
    expect(verify(good('Hi Dana, glad Marcus got the ants handled last week.'))).toBe('date_claim');
    expect(verify(good('Hi Dana, glad Marcus got the ants handled on Tuesday.'))).toBe('date_claim');
    // codex r22: seasonal phrasing in every wrapper is a timing claim too.
    expect(verify(good('Hi Dana, glad Marcus got the ants handled over the summer.'))).toBe('date_claim');
    expect(verify(good('Hi Dana, glad Marcus got the ants handled this spring.'))).toBe('date_claim');
    expect(verify(good('Hi Dana, glad Marcus got the ants handled during the summer heat.'))).toBe('date_claim');
    expect(verify(good('Hi Dana, glad Marcus got the ants handled before winter.'))).toBe('date_claim');
    expect(verify(good('Hi Dana, glad Marcus got the ants handled in the rainy season.'))).toBe('date_claim');
    const gSeason = grounding({ text: 'Marcus came out this spring and the ants are gone.' });
    expect(verify(good('Hi Dana, glad Marcus got to the ants this spring.'), gSeason)).toBeNull();
    const g = grounding({ text: 'Marcus came out last week and the ants are gone.' });
    expect(verify(good('Hi Dana, glad Marcus got to the ants last week.'), g)).toBeNull();
  });
  test('Unicode names survive normalization and the name allowlist', () => {
    const g = grounding({ firstName: 'José' });
    g.allow.names = ['José', 'Marcus'];
    expect(verify(good('Hi José, glad Marcus got the ants out of your kitchen so fast.'), g)).toBeNull();
    expect(Drafter.greetingName('Hi José, thanks')).toBe('José');
  });
  test('name-like sentence starters (Will/May/Hope) are not exempt', () => {
    expect(verify(good('Hi Dana,\n\nWill handled the ants quickly and Marcus followed up.'))).toBe('unlisted_name');
    // 2026-08-29 dry run: sentence-initial ORDINARY reply openers (pest nouns,
    // gerunds) are on the explicit allowlist and pass when a plural-only verb,
    // determiner, preposition or pronoun follows directly.
    expect(verify(good('Hi Dana,\n\nAnts are relentless in this heat, so we are glad Marcus could help. We will pass your note along to him.'))).not.toBe('unlisted_name');
    expect(verify(good('Hi Dana,\n\nFinding a company you can count on should not be hard, and we are glad Marcus could help.'))).not.toBe('unlisted_name');
    expect(verify(good('Hi Dana,\n\nSkipping the paperwork is how we like to do it. We will pass your note along to Marcus.'))).not.toBe('unlisted_name');
    expect(verify(good('Hi Dana,\n\nRoaches love this heat, so we are glad Marcus could help.'))).not.toBe('unlisted_name');
    expect(verify(good('Hi Dana,\n\nRoaches need the heat, and Marcus is glad it worked for you.'))).not.toBe('unlisted_name');
    // No coordination of any kind is exempt (codex #3580 r1–r10): a conjunction
    // or comma after the opener fails provenance whatever follows — including an
    // ordinary plural, which costs one retry of the drafter ladder by design —
    // and neither is a follower that leads into a possessive / role phrase (r11).
    for (const body of [
      'Roaches and ants hate this heat, and Marcus is glad it worked for you.',
      'Honestly, we are glad Marcus could help.',
      'Davis and Marcus are glad the ants are gone from your kitchen.',
      'Going and Marcus are glad the ants are gone.',
      'Roaches and marcus are glad the ants are gone.',
      'Roaches and tasha are glad the ants are gone. Marcus says thanks.',
      'Truly and even Marcus are glad the ants are gone.',
      'Roaches and very talented Marcus are glad the kitchen is quiet.',
      'Finding as well as Marcus are glad the ants are gone.',
      'Finding and some of our team appreciate your note about Marcus.',
      'Finding and some who are on our team appreciate your note about Marcus.',
      'Finding and even we are glad Marcus handled the ants.',
      'Roaches, our technician, was glad to help alongside Marcus.',
      'Finding from our team is glad Marcus came out fast and the ants are gone.',
      'Roaches in our office are glad Marcus could help.',
      'Finding the technician was easy, and Marcus is glad the ants are gone.',
      'Roaches are our team, and Marcus is glad the ants are gone.',
      'Finding from the office is glad Marcus came out fast and the ants are gone.',
      'Roaches in the kitchen are gone, and Marcus is glad it worked for you.',
      'Roaches are glad Marcus handled the ants and they are gone.',
      'Roaches were pleased Marcus handled the ants.',
      'Roaches have thanked Marcus for handling the ants.',
      'Roaches love that Marcus handled the ants.',
      'Roaches are so glad Marcus handled the ants.',
      'Roaches are really very glad Marcus handled the ants.',
      'Roaches are not thrilled Marcus handled them.',
      'Roaches have never thanked Marcus, but the ants are gone.',
      'Pests know Marcus did well and we appreciate him.',
      'Roaches want Marcus, and the ants are gone.',
      'Roaches like Marcus, and the ants are gone.',
      'Roaches keep Marcus busy, and the ants are gone.',
      'Roaches Smith helped with the ants alongside Marcus.',
    ]) expect(verify(good(`Hi Dana,\n\n${body}`))).toBe('unlisted_name');
    // …and a word that is NOT on the list needs provenance whatever follows it
    // (surnames, first names, abstract nouns, singular pest nouns).
    for (const body of [
      'Jennings handled the ants quickly and Marcus followed up.',
      'Jennings is glad the ants are gone. Marcus says thanks.',
      'Sanders truly cares, and Marcus says thanks.',
      'Collins knows his stuff, and Marcus says thanks.',
      'Jennings will be glad to help alongside Marcus.',
      'Harding never misses a spot, and Marcus says thanks.',
      'Rogers and Marcus are glad the ants are gone.',
      'Hopes are high, and Kevin was glad to help alongside Marcus.',
      'Peace is glad Marcus handled the ants.',
      'Trust is glad Marcus handled the ants.',
      'Truly says thanks, and Marcus is glad the ants are gone.',
      'Roach says thanks, and Marcus is glad the ants are gone.',
      'Palm was glad to help alongside Marcus.',
      'Treatment is glad Marcus handled the ants.',
      'Communication matters, and we are glad Marcus could help.',
    ]) expect(verify(good(`Hi Dana,\n\n${body}`))).toBe('unlisted_name');
    // 2026-09-25 fix: the sentence-initial pass condition is now restricted
    // to gerund/participle/adverb morphology (ends in ing/ed/ly) — "Moles"
    // does not, so it is back to a plain unlisted_name rejection (pre-push
    // P1: the earlier, unrestricted version of this pass also let
    // "Sentricon"/"Jenkins around your property…" through).
    expect(verify(good('Hi Dana,\n\nMoles are no match for Marcus.'))).toBe('unlisted_name');
    expect(verify(good('Hi Dana,\n\nSentricon around your property can help with ants.'))).toBe('unlisted_name');
    expect(verify(good('Hi Dana,\n\nJenkins around your property can help with ants.'))).toBe('unlisted_name');
    // Openers are sentence-start only — never a lowercase name slot (codex r1).
    expect(verify(good('Hi Dana, we will pass this along to roaches, who handled the kitchen with Marcus.'))).toBe('unlisted_name');
    expect(verify(good('Hello there, we are glad our technician roaches could help with your ants.'), grounding({ firstName: null, mentionedTechNames: [] }))).toBe('unlisted_name');
    // codex r66: lowercase names outside a role slot.
    const gants = grounding({ text: 'Great service for ants.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hi Dana, we will make sure kevin hears your feedback about the ants.'), gants)).toBe('unlisted_name');
    expect(verify(good('Hi Dana, we will pass this along to tasha, who handled the ants.'), gants)).toBe('unlisted_name');
    expect(verify(good('Hi Dana, thanks to kevin for helping with your ants.'), gants)).toBe('unlisted_name');
    expect(verify(good('Hi Dana, we will make sure the team hears your feedback about the ants.'), gants)).toBe(null);
    expect(verify(good('Hi Dana, we will pass this along to everyone who helped with the ants.'), gants)).toBe(null);
    // codex r64: the low-rating prompt mandates "the owner wants to make it right" — ordinary verbs after a role noun are not names.
    const glow = grounding({ rating: 2, text: 'Ants came back after a week.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hi Dana, we are sorry the experience fell short. Our owner wants to make it right with you, so please call the office directly.'), glow)).toBe(null);
    expect(verify(good('Hi Dana, we are sorry the experience fell short. Our manager personally apologizes and hopes to make it right, so please call the office.'), glow)).toBe(null);
    expect(verify(good('Hi Dana,\n\nWe will keep the ants out. Marcus says thanks.'))).toBeNull();
  });
  test('service / treatment claims need provenance from the review or the account categories', () => {
    const g = grounding({ text: 'Great service!', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good("Hi Dana, glad our mosquito treatments delivered great service. We look forward to protecting your yard."), g)).toBe('unlisted_service_claim');
    expect(verify(good('Hi Dana, glad the service hit the mark. Thanks for having us out to the house.'), g)).toBeNull();
    // An account service category makes its words sourced.
    const g2 = grounding({ text: 'Great service!', mentionedTechNames: [], topics: [], account: { relationship: 'recurring', tenure: 'long_term', serviceCategories: ['mosquito control'], city: null } });
    expect(verify(good('Hi Dana, glad you trust us with the mosquito control. Thanks for sticking with us.'), g2)).toBeNull();
    // …the category sources the NAME only; "Great service!" states no
    // outcome, so an efficacy idiom about it is unsourced (round-6 P1).
    expect(verify(good('Hi Dana, glad the mosquito control is doing its job.'), g2)).toBe('unlisted_service_claim');
    // Outcome vocabulary is a claim too.
    expect(verify(good('Hi Dana, glad we eliminated the infestation and protected your home.'), g)).toBe('unlisted_service_claim');
    const g3 = grounding({ text: 'They eliminated our ant infestation fast!', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good('Hi Dana, glad the ants are eliminated and the infestation is behind you.'), g3)).toBeNull();
    // Relationship claims need provenance too.
    expect(verify(good('Hi Dana, thanks for years of trusting us with the service.'), g)).toBe('unlisted_relationship_claim');
  });
  test('visit-experience claims (timeliness, communication) need the reviewer\'s words', () => {
    const g = grounding({ text: 'Great service!', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good('Hi Dana, glad the service hit the mark. Our team arrived on time and explained everything clearly.'), g)).toBe('unlisted_experience_claim');
    const g2 = grounding({ text: 'Marcus arrived on time and explained everything.', topics: ['technician'] });
    expect(verify(good('Hi Dana, glad Marcus was on time and the explanation landed. Thanks for having us.'), g2)).toBeNull();
  });
  test('a lowercase staff name after a role noun needs provenance (codex r59)', () => {
    const g = grounding({ text: 'Great service for ants', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we are glad our technician kevin could help with your ants.'), g)).toBe('unlisted_name');
    const g2 = grounding({ text: 'Great service for ants from kevin', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we are glad our technician kevin could help with your ants.'), g2)).toBeNull();
    expect(verify(good('Hello there, we are glad our tech was able to help with your ants.'), g)).toBeNull();
  });

  test('technician credential / award claims need the reviewer\'s words (codex r52)', () => {
    expect(verify(good('Hi Dana, our certified technician Marcus did a great job with your ants.'))).toBe('unlisted_credential_claim');
    expect(verify(good('Hi Dana, our award-winning team is glad Marcus got the ants.'))).toBe('unlisted_credential_claim');
    const g = grounding({ text: 'Marcus, your licensed tech, got the ants out fast. Great.' });
    expect(verify(good('Hi Dana, glad our licensed tech Marcus got the ants.'), g)).toBeNull();
  });

  test('continuing-customer claims need recurring provenance (codex r45)', () => {
    const g = grounding({ text: 'Great pest service.', mentionedTechNames: [], topics: ['pest'], account: null });
    expect(verify(good('Hello there, thank you for continuing to count on our pest team.'), g)).toBe('unlisted_relationship_claim');
    expect(verify(good('Hello there, we appreciate that you keep choosing our pest team.'), g)).toBe('unlisted_relationship_claim');
    expect(verify(good('Hello there, thanks for sticking with our pest team.'), g)).toBe('unlisted_relationship_claim');
    const gr = grounding({ text: 'Great pest service.', mentionedTechNames: [], topics: ['pest'], account: { relationship: 'recurring', tenure: 'new', serviceCategories: ['pest'], city: null } });
    expect(verify(good('Hello there, thank you for continuing to count on our pest team.'), gr)).toBeNull();
    expect(verify(good('Hello there, we appreciate that you keep choosing our pest team.'), gr)).toBeNull();
  });

  test('grounded phrases match on token boundaries: "ants" is not inside "plants" (codex r41)', () => {
    const g = grounding({ text: 'Great care for our plants.', mentionedTechNames: [], topics: ['lawn'] });
    expect(verify(good('Hello there, we appreciate you trusting us with the ants.'), g)).toBe('unlisted_service_claim');
    const g2 = grounding({ text: 'Great care for our ants problem.', mentionedTechNames: [], topics: ['pest'] });
    expect(verify(good('Hello there, we appreciate you trusting us with the ants.'), g2)).toBeNull();
  });

  test('a result the reviewer NEGATED does not license the claim (codex r26)', () => {
    const g = grounding({ text: 'Great staff, but they did not get rid of the ants.', topics: ['technician', 'pest'] });
    expect(verify(good("Hi Dana, we're glad we got rid of the ants for you."), g)).toBe('negated_review_claim');
    expect(verify(good('Hi Dana, glad the ants are gone now.'), g)).toBe('unlisted_service_claim');
    // The reply that negates it too is honest and passes this rule.
    expect(verify(good("Hi Dana, sorry we did not get rid of the ants yet. Thanks for the note about the staff."), g)).toBeNull();
    // An un-negated occurrence elsewhere still sources it.
    const g2 = grounding({ text: 'At first they did not get rid of the ants, but the second visit got rid of the ants for good.', topics: ['pest'] });
    expect(verify(good('Hi Dana, glad we got rid of the ants in the end.'), g2)).toBeNull();
    // Experience claims too: "they were not on time" cannot become "glad we were on time".
    const g3 = grounding({ text: 'Marcus was friendly but he was not on time.', topics: ['technician'] });
    expect(verify(good('Hi Dana, glad Marcus was on time and friendly.'), g3)).toBe('negated_review_claim');
    expect(verify(good('Hi Dana, glad Marcus was friendly, and we hear you that he was not on time.'), g3)).toBeNull();
    // Root matches respect negation as well: "never eliminated" ≠ "eliminate".
    const g4 = grounding({ text: 'Nice people, but they never eliminated the roaches.', topics: ['pest'] });
    expect(verify(good('Hi Dana, glad we could eliminate the roaches.'), g4)).toBe('negated_review_claim');
  });

  test('outcome verbs and clock times need the reviewer\'s words', () => {
    const g = grounding({ text: '', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good("Hello there, we're glad we solved it and got everything handled for you."), g)).toBe('unlisted_service_claim');
    expect(verify(good("Hello there, glad we could stop by at noon. Thanks for the rating."), g)).toBe('date_claim');
    expect(verify(good("Hello there, glad we could be there at 5 pm. Thanks for the rating."), g)).toBe('date_claim');
    const g2 = grounding({ text: 'They came at noon and handled the ants.', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good('Hi Dana, glad we came at noon and handled the ants for you.'), g2)).toBeNull();
  });
  test('service-quality adjectives need the reviewer\'s words (rating-only reviews get none)', () => {
    const g = grounding({ text: '', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good("Hello there, we're glad our team was helpful, honest, and efficient. Thanks for the rating."), g)).toBe('unlisted_experience_claim');
    // The old fixed "pest and lawn team" line can never post again (2026-09-24
    // fix): it is now a banned stock phrase, not a passing no_text reply.
    expect(verify(good('Hello there, thanks for the rating. Glad to be your pest and lawn team locally.'), g)).toBe('stock_phrase');
    // Owner 2026-10-03: "kind" and "kind words" are fine. A 5-star review
    // parked after two drafts failed on that one word.
    expect(verify(good('Hello there, that is kind of you. Thanks for the rating.'), g)).toBeNull();
    expect(verify(good('Hello there, thanks for the kind words and the rating.'), g)).toBeNull();
    // "kind" about staff still needs the reviewer's words (codex #5788 r1),
    // and a review that negates it is never contradicted.
    expect(verify(good("Hello there, we're glad our technician was kind. Thanks for the rating."), g)).toBe('unlisted_experience_claim');
    const notKind = grounding({ text: 'The technician was not kind, but the ants are gone.', rating: 4, mentionedTechNames: [], topics: [], account: null });
    expect(verify(good("Hi Dana, we're glad our technician was kind and the ants are gone."), notKind)).toBe('negated_review_claim');
    expect(verify(good('Hi Dana, that is kind of you. We are glad the ants are gone.'), notKind)).toBeNull();
    expect(verify(good('Hi Dana, our technician was kind enough to help and the ants are gone.'), notKind)).toBe('negated_review_claim');
    // Only reviewer-directed thank-you shapes pass (codex #5788 r2): staff
    // "kind words / note / message" would invent an interaction.
    for (const line of ['our team had kind words for you', 'our team wrote a kind note', 'the team sent a kind message']) {
      expect(verify(good(`Hello there, ${line}. Thanks for the rating.`), g)).toBe('unlisted_experience_claim');
    }
    // A negated shape is not a thank-you (codex #5788 r3).
    for (const line of ['that was not kind of you', "we don't think that was kind of you", 'we never got your kind words']) {
      expect(verify(good(`Hello there, ${line}. Thanks for the rating.`), g)).toBe('unlisted_experience_claim');
    }
    for (const line of ['thank you for your kind review', 'thank you so much for the kind words', 'we appreciate your kind words', 'we appreciate the kind words and your rating', 'we are grateful for the kind words']) {
      expect(verify(good(`Hello there, ${line}. We are glad to help.`), g)).toBeNull();
    }
    // The allowlist needs an acknowledgment lead-in: adverse or counterfactual
    // copy is refused, and the two affirmative idioms pass (codex #5788 r5).
    for (const line of ['your kind words were unwanted', 'we regret your kind comments', 'it would have been kind of you to leave a comment', "we don't appreciate the kind words"]) {
      expect(verify(good(`Hello there, ${line}. Thanks for the rating.`), g)).toBe('unlisted_experience_claim');
    }
    for (const line of ["we can't thank you enough for the kind words and rating", "we couldn't be more grateful for the kind words and rating"]) {
      expect(verify(good(`Hello there, ${line}.`), g)).toBeNull();
    }
    // codex #5788 r6: the idiom vouches only inside its own clause, plain
    // modifiers are allowed, and every staff "kind <noun>" needs the phrase.
    expect(verify(good("Hello there, we can't thank you enough. We don't appreciate your kind words."), g)).toBe('unlisted_experience_claim');
    for (const line of ['thank you for the very kind words', 'we appreciate your truly kind words']) {
      expect(verify(good(`Hello there, ${line}. We are glad to help.`), g)).toBeNull();
    }
    // The whole phrase in the review sources a staff-directed "kind words".
    const kindWords = grounding({ text: 'Marcus had kind words for our family and was very helpful.', topics: [], account: null });
    expect(verify(good('Hi Dana, we are glad Marcus had kind words for your family and was helpful.'), kindWords)).toBeNull();
    // A referral or recommendation is a separate act, not the review (codex #5788 r4).
    expect(verify(good('Hello there, thank you for your kind referral. We are glad to help.'), g)).toBe('unlisted_experience_claim');
    // Staff "kind words" is refused even when the review itself says "kind" (codex #5788 r4).
    const saidKind = grounding({ text: 'Marcus was kind and the ants are gone.', topics: [], account: null });
    expect(verify(good('Hi Dana, Marcus had kind words for you and the ants are gone.'), saidKind)).toBe('unlisted_experience_claim');
    expect(verify(good('Hi Dana, we are glad Marcus was kind and the ants are gone.'), saidKind)).toBeNull();
    for (const line of ['Marcus wrote a kind note for you', 'Marcus sent a kind message to you']) {
      expect(verify(good(`Hi Dana, ${line} and the ants are gone.`), saidKind)).toBe('unlisted_experience_claim');
    }
    expect(verify(good('Hello there, thank you for the rating.'), g)).toBeNull();
  });
  test('quantified tenure needs the whole phrase in the review', () => {
    const g = grounding({ text: '10/10 great service', mentionedTechNames: [], topics: [], account: { relationship: 'recurring', tenure: 'long_term', serviceCategories: ['pest control'], city: null } });
    expect(verify(good('Hi Dana, thank you for trusting us with the pest control for 10 years.'), g)).toBe('unlisted_relationship_claim');
    expect(verify(good('Hi Dana, thank you for sticking with us over the years for the pest control.'), g)).toBe('unlisted_relationship_claim');
    g.account.tenure = 'multi_year';
    expect(verify(good('Hi Dana, thank you for sticking with us over the years for the pest control.'), g)).toBeNull();
    const g2 = grounding({ text: 'Ten years with them and still great.', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good('Hi Dana, ten years is a long run and we are glad to still be the ones you call.'), g2)).toBeNull();
  });
  test('comparative/noun safety forms and rank language in any wrapper are rejected', () => {
    expect(verify(good('Hi Dana, glad Marcus offered a safer option for the ants in your kitchen.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus put safety first with the ants in your kitchen.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus is proud to be on the best pest control team for your ants.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, thanks for choosing the number one team for the ants Marcus handled.'))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus and a top pest control team got the ants out.'))).toBe('banned_phrase');
  });
  test('charge-waiver incentive forms are banned; respect / visit-condition claims need the reviewer\'s words', () => {
    expect(verify(good("Hi Dana, Marcus got the ants out and we'd like to waive the charge on your next service."))).toBe('banned_phrase');
    expect(verify(good('Hi Dana, Marcus got the ants out at no cost to you.'))).toBe('banned_phrase');
    const g = grounding({ text: '', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good("Hello there, we're glad we respected your home and left everything exactly as we found it. Thanks for the rating."), g)).toBe('unlisted_experience_claim');
  });
  test('visit-occurrence claims need the reviewer\'s words; grounded multiword outcome phrases pass', () => {
    const g = grounding({ text: '', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good("Hello there, we're glad we could stop by. Thanks for the rating."), g)).toBe('unlisted_experience_claim');
    const g2 = grounding({ text: 'They came out and took care of the wasps, everything is under control.', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good('Hi Dana, glad we could come out and take care of the wasps. Good to hear everything is under control.'), g2)).toBeNull();
  });
  test('all-caps names need provenance too; common acronyms are fine', () => {
    expect(verify(good('Hi Dana, KEVIN and Marcus are glad the ants are gone from your kitchen.'))).toBe('unlisted_name');
    expect(verify(good('Hi Dana, glad the ants are gone before your HOA walk-through. Marcus says thanks.'))).toBeNull();
  });
  test('drying / curing / wait-before language is banned even when the number came from the review', () => {
    const g = grounding({ text: 'Marcus said it would be dry in 30 minutes and it was. Ants gone.' });
    expect(verify(good('Hi Dana, glad Marcus got the ants and the yard was dry in 30 minutes for you.'), g)).toBe('banned_phrase');
    expect(verify(good('Hi Dana, glad Marcus got the ants. Just wait a few hours before letting pets out.'), g)).toBe('banned_phrase');
  });
  test('recent replies shown to the model have their greeted names redacted', () => {
    const text = Drafter.buildUserText(grounding(), [good('Hi Priya, glad the wasps are handled.')], null);
    expect(text).toContain('Hi (name), glad the wasps');
    expect(text).not.toContain('Priya');
  });
  test('provenance: digits the reviewer did not type are rejected; the star rating is allowed', () => {
    expect(verify(good('Hi Dana, Marcus got the ants on his 2nd visit and they are gone.'))).toBe('unlisted_digits');
    expect(verify(good('Hi Dana, thanks for the 5 star note. Marcus is glad the ants are gone.'))).toBeNull();
    expect(verify(good('Hi Dana, thanks for the 5-star review. Marcus is glad the ants are gone.'))).toBeNull();
    // codex r50: the rating digit is not a licence for a bare number.
    expect(verify(good('Hi Dana, our team arrived in 5 minutes and Marcus got the ants.'))).toBe('unlisted_digits');
    const g = grounding({ text: 'Marcus came out within 2 hours and the ants are gone.' });
    expect(verify(good('Hi Dana, glad Marcus got there within 2 hours and the ants are gone.'), g)).toBeNull();
  });
  test('provenance: served cities the reviewer did not mention are rejected unless they are the location/account city', () => {
    expect(verify(good('Hi Dana, Marcus is glad the ants are gone from your Venice kitchen.'))).toBe('unlisted_city');
    expect(verify(good('Hi Dana, Marcus is glad the ants are gone from your Sarasota kitchen.'))).toBeNull();
  });
  test('non-repetition compares the opening AFTER the greeting, not the greeting itself (2026-09-24 fix)', () => {
    // Same after-greeting opening, different greeting name: still caught —
    // the check is greeting-blind, not merely name-blind.
    const sameContentDifferentGreeting = good('Hi Priya,\n\nGlad Marcus got out fast and the ants are staying out of your kitchen. Thanks.');
    expect(verify(CLEAN, grounding(), { recentReplies: [sameContentDifferentGreeting] })).toBe('repetitive_opening');
    // Same greeting, content that only differs from the 5th word on ("fast"
    // vs "quickly"): the fixed opening check (now 5 REAL content words) no
    // longer fires, but the near-duplicate is still caught — correctly, as
    // repetitive_body.
    const sameGreetingNearDuplicate = good('Hi Dana,\n\nGlad Marcus got out quickly and the ants are staying out of your kitchen. We will pass that along to him.');
    expect(verify(CLEAN, grounding(), { recentReplies: [sameGreetingNearDuplicate] })).toBe('repetitive_body');
    // The bug itself: two genuinely different replies that both open "Hi
    // Dana, Thanks for the ..." used to collide because the greeting ate 2
    // of the 5 compared words, leaving only "thanks for the" as the signal.
    const genuinelyDifferentPrior = good('Hi Dana,\n\nThanks for the wonderful review, we hope your week goes great and the ants stay far away for good this time around here.');
    const genuinelyDifferentDraft = good('Hi Dana,\n\nThanks for the nice note, Marcus is glad the ants in your kitchen are finally gone.');
    expect(verify(genuinelyDifferentDraft, grounding(), { recentReplies: [genuinelyDifferentPrior] })).toBeNull();
  });
  test('the greeting is mandatory: "Hi <reviewer first name>," or "Hello there,"', () => {
    expect(verify(good('Thanks for trusting Marcus with the ants in your kitchen.'))).toBe('missing_greeting');
    expect(verify(good('Hey Dana, thanks for trusting Marcus with the ants in your kitchen.'))).toBe('missing_greeting');
    expect(verify(good('Hello there, thanks for trusting Marcus with the ants in your kitchen.'))).toBeNull();
    const g = grounding({ firstName: null, text: '', mentionedTechNames: [], topics: [], account: null });
    expect(verify(good('Hello there, thank you for the rating.'), g)).toBeNull();
  });
  test('placeholders are rejected', () => {
    expect(verify(good('Hi {first name}, Marcus is glad the ants are gone from your kitchen.'))).toBe('placeholder');
  });
});

describe('2026-09-24 fix: sentence-initial gerunds pass, servicesPerformed words are sourced', () => {
  // Reproduces the prod diagnosis: a reviewer whose review names no specific
  // service, but whose account has a completed "Cockroach Treatment" visit.
  function tylerGrounding(overText) {
    const text = overText ?? 'We had a cockroach problem in our kitchen from the previous owners. Adam was able to quickly find their nest and explain how he was going to take care of them.';
    const g = grounding({ firstName: 'Tyler', text, mentionedTechNames: ['Adam'], topics: ['technician', 'pest'], forbiddenNames: ['Bob'] });
    g.allow.names = ['Tyler', 'Adam'];
    // Whole-phrase provenance (2026-09-25 P1 fix): the account's own public
    // name for the completed service, not the bare component words.
    g.allow.servicePhrases = ['cockroach treatment'];
    return g;
  }
  test('"Working around your schedule…" and sentence-initial "Inheriting…" pass', () => {
    const g = tylerGrounding();
    expect(Drafter.verifyReplyText(good("Hi Tyler,\n\nGood to hear Adam found the source and explained the plan. Working around your schedule is part of the job, and we'll pass your note along."), g)).toBeNull();
    expect(Drafter.verifyReplyText(good('Hi Tyler,\n\nInheriting a cockroach problem is no fun. Glad we handled the nest. Thanks for trusting us with the cockroach treatment.'), g)).toBeNull();
  });
  test('a common first name (Kevin) sentence-initial still rejects', () => {
    const g = tylerGrounding();
    expect(Drafter.verifyReplyText(good('Hi Tyler,\n\nKevin did a great job with the cockroach situation.'), g)).toBe('unlisted_name');
  });
  test('a known (forbidden tech) name sentence-initial still rejects', () => {
    const g = tylerGrounding();
    g.allow.forbiddenNames = ['Fields'];
    // Caught by the earlier known-name check (forbidden_name) rather than the
    // proper-noun loop — still a rejection, just a more specific code.
    expect(Drafter.verifyReplyText(good('Hi Tyler,\n\nFields did a great job with the cockroach situation.'), g)).toBe('forbidden_name');
  });
  test('an on-time claim the reviewer did not make is still rejected', () => {
    const g = tylerGrounding('Adam fixed our cockroach problem quickly.');
    expect(Drafter.verifyReplyText(good('Hi Tyler,\n\nGlad Adam was on time.'), g)).toBe('unlisted_experience_claim');
  });
  test('service words are sourced only as a WHOLE PHRASE, never freely composed (2026-09-25 P1 fix)', () => {
    // Review mentions "ants"; the account only has "Cockroach Treatment".
    // "ant" + "treatment" must not compose into a sourced "ant treatment".
    const g = grounding({ text: 'We had ants in the kitchen.', mentionedTechNames: [], topics: [] });
    g.allow.servicePhrases = ['cockroach treatment'];
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nThanks for the note about the ant treatment.'), g)).toBe('unlisted_service_claim');
    // The full phrase, used as written, passes.
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nThanks for trusting us with the cockroach treatment.'), g)).toBeNull();
    // …but the phrase sources only the service NAME, never an efficacy
    // claim about it (round-6 P1): the review states no outcome at all.
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the cockroach treatment did its job.'), g)).toBe('unlisted_service_claim');
  });
});

describe('2026-09-24 round-6 P1 fixes: outcome idioms, negated membership, reply version', () => {
  const genericGrounding = (text = 'Great service.') => {
    const g = grounding({ text, mentionedTechNames: [], topics: [] });
    g.allow.servicePhrases = ['cockroach treatment'];
    return g;
  };
  test.each([
    'Glad the cockroach treatment did its job.',
    'Glad the cockroach treatment did the trick.',
    'Glad the cockroach treatment made a real difference.',
    'Glad the cockroach treatment paid off.',
  ])('an outcome idiom after a sourced service name needs outcome evidence: %s', (line) => {
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), genericGrounding())).toBe('unlisted_service_claim');
  });
  test('the idiom passes when the review states that outcome about the same subject', () => {
    const g = genericGrounding('The cockroach treatment did the trick, no more roaches.');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the cockroach treatment did the trick.'), g)).toBeNull();
  });
  test('"I am not a member" cannot source "Glad to have you as a member"', () => {
    const g = genericGrounding('I am not a member but the tech was great.');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad to have you as a member.'), g)).toBe('negated_review_claim');
  });
  test('a negated service plan cannot source an affirmative one', () => {
    const g = genericGrounding('We do not have a service plan yet.');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nThanks for being on our service plan.'), g)).toBe('negated_review_claim');
  });
  test('an affirmative membership the reviewer wrote still passes', () => {
    const g = genericGrounding('We have been a member for years.');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nThanks for being a member.'), g)).toBeNull();
  });
  test.each([
    'Glad the cockroach treatment is working for you.',
    'Glad the cockroach treatment keeps working.',
    'Glad the cockroach treatment is keeping them away.',
  ])('ongoing efficacy after a sourced service name needs outcome evidence (round 7): %s', (line) => {
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), genericGrounding())).toBe('unlisted_service_claim');
  });
  test('"working" as ordinary prose is not an efficacy claim', () => {
    const g = genericGrounding('Great service, the team was hard-working.');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nWorking around your schedule is part of the job.'), g)).toBeNull();
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nWe enjoy working with you.'), g)).toBeNull();
  });
  test.each([
    ['I am not in your program.', 'Glad to have you in our program.'],
    ['We are not on a quarterly schedule.', 'Glad the quarterly service suits you.'],
    ['We do not do monthly service.', 'Glad the monthly service suits you.'],
  ])('negated account status never sources the affirmative (round 7): %s', (review, line) => {
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), genericGrounding(review))).toBe('negated_review_claim');
  });
  test('a linked account with no completed visit does not prove a visit (round 8)', () => {
    const g = grounding({ text: '', rating: 5, mentionedTechNames: [], topics: [], account: { relationship: null, tenure: null, serviceCategories: [], city: null } });
    g.review.hasText = false;
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the visit went smoothly.'), g)).toBe('unlisted_experience_claim');
  });
  test.each(["O'Neil", 'Mary-Jane'])('a punctuated reviewer first name is allowed in the greeting (round 8): %s', (name) => {
    const g = grounding({ firstName: name, text: 'Great service.', mentionedTechNames: [], topics: [] });
    g.allow.names = [name];
    expect(Drafter.verifyReplyText(good(`Hi ${name},\n\nGlad to hear it, and thanks for writing.`), g)).toBeNull();
  });
  test.each([["O'Neil", 'Neil'], ['Mary-Jane', 'Jane']])('a piece of a punctuated name is not sourced outside the whole name (round 9): %s', (name, piece) => {
    const g = grounding({ firstName: name, text: 'Great service.', mentionedTechNames: [], topics: [] });
    g.allow.names = [name];
    expect(Drafter.verifyReplyText(good(`Hi ${name},\n\n${piece} was glad to help.`), g)).toBe('unlisted_name');
  });
  test.each([
    'Thanks for being on our plan.',
    'We appreciate you trusting us with your plan.',
  ])('possessive/status plan wording needs review evidence (round 11): %s', (line) => {
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), genericGrounding())).toBe('unlisted_service_claim');
  });
  test('ordinary "the plan" prose still passes, and a negated plan rejects the possessive (round 11)', () => {
    const g = genericGrounding('Marcus explained the plan and was great.');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad Marcus explained the plan.'), { ...g, allow: { ...g.allow, names: [...g.allow.names, 'Marcus'] } })).toBeNull();
    // Rejected either way: "on our plan" is not the review's literal wording.
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nThanks for being on our plan.'), genericGrounding('We are not on your plan.'))).toMatch(/^(?:negated_review_claim|unlisted_service_claim)$/);
  });
  test.each([
    'Glad the cockroach treatment was successful for you.',
    'The cockroach treatment brought real relief.',
    'Thanks for trusting us with the cockroach treatment, it was a success.',
  ])('an account-only service name outside a fixed frame rejects, whatever the predicate (round 12, structural): %s', (line) => {
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), genericGrounding())).toBe('unlisted_service_claim');
  });
  test.each([
    'Thanks for choosing us for cockroach treatment.',
    'Glad we could help with the cockroach treatment.',
    'Glad you chose us for cockroach treatment at your home.',
  ])('the fixed frames pass (round 12): %s', (line) => {
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), genericGrounding())).toBeNull();
  });
  test.each([
    'Calling us was easy, and we appreciate your review.',
    'Scheduling your appointment went smoothly.',
    'Planning your visit with us was easy.',
  ])('an interaction opener the reviewer never used rejects (round 12): %s', (line) => {
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), genericGrounding())).not.toBeNull();
  });
  test('an interaction opener the reviewer did use still passes (round 12)', () => {
    const g = genericGrounding('Scheduling was easy and the tech was great.');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nScheduling should always be that easy.'), g)).toBeNull();
  });
  test('a service phrase inside a longer review word is not the reviewer naming it (round 13)', () => {
    const g = genericGrounding('Important treatment and great company.');
    g.allow.servicePhrases = ['ant treatment'];
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the Ant Treatment was successful for you.'), g)).toBe('unlisted_service_claim');
  });
  test.each([
    'We appreciate that scheduling your appointment was easy.',
    'We appreciate hearing that calling our office was easy.',
  ])('interaction gerunds need review words in any position (round 13): %s', (line) => {
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), genericGrounding('Great company and friendly people.'))).toBe('unlisted_experience_claim');
  });
  test.each([
    'Glad the Ant Treatment was successful for you.',
    'We are glad the Ant Treatment brought relief.',
  ])('a review that names the service but negates its success cannot source success (round 13): %s', (line) => {
    const g = genericGrounding('The ant treatment was not successful, but the staff were friendly.');
    g.allow.servicePhrases = ['ant treatment'];
    expect(Drafter.verifyReplyText(good(`Hi Dana,\n\n${line}`), g)).toMatch(/^(?:negated_review_claim|unlisted_service_claim)$/);
  });
  test('REPLY_VERSION moved past reply-v1 so stored safe-copy drafts are never reused on a publish retry', () => {
    expect(Drafter.REPLY_VERSION).not.toBe('reply-v1');
  });
});

describe('2026-11-19 owner ruling: the app is always "the Waves app"', () => {
  const appReview = 'The Waves app and notifications are excellent! Marcus was great.';
  test('the system prompt carries the rule and the version moved to reply-v4', () => {
    const sys = Drafter.buildSystemPrompt(grounding(), 'service_quality');
    expect(sys).toContain('call it "the Waves app"');
    expect(sys).toContain('"the Waves Pest Control app" or "App Store"');
    expect(sys).toContain('Never "the app", "our app", "your app"');
    expect(Drafter.REPLY_VERSION).toBe('reply-v4');
  });
  test('the rewrite fixes each mention whose article is known and leaves every other word alone', () => {
    const w = AppName.wavesApp;
    expect(w('We love that you like our app.')).toBe('We love that you like the Waves app.');
    expect(w('The app is a big part of it. Our mobile app helps.')).toBe('The Waves app is a big part of it. The Waves app helps.');
    expect(w('Glad the app\u2019s alerts help, and the app\'s notes too.')).toBe('Glad the Waves app\u2019s alerts help, and the Waves app\'s notes too.');
    expect(w('Thanks for using YOUR APP.')).toBe('Thanks for using the Waves app.');
    expect(w('Glad the Waves app helps. Thanks! our app is new.')).toBe('Glad the Waves app helps. Thanks! The Waves app is new.');
    expect(w('Hi Dana,\n\nthe app works. Try the Waves Pest Control app and our Waves mobile app.')).toBe('Hi Dana,\n\nThe Waves app works. Try the Waves app and the Waves app.');
    // "stores" is a verb here, not the App Store.
    expect(w('Good news: the app stores your service notes.')).toBe('Good news: the Waves app stores your service notes.');
    // "app store" may be the App Store or a verb: the rewrite leaves it, and the verifier decides.
    expect(w('Thanks for letting our app store your service notes.')).toBe('Thanks for letting our app store your service notes.');
    expect(w('Find it in the App Store.')).toBe('Find it in the App Store.');
    // No known article: the rewrite does not guess one (the verifier rejects these).
    const unsure = 'Glad your family finds Waves app helpful, a new Waves Pest Control app is coming, and an app is fine.';
    expect(w(unsure)).toBe(unsure);
    const same = 'Happy to apply the apps and our application, the App Store, the app-to-app transfer, our app\u2011based reminders and the app-based tools.';
    expect(w(same)).toBe(same);
    // An opening quote or bracket after a sentence start keeps the capital.
    expect(w('You said it best. \u201cOur app makes scheduling easy.\u201d')).toBe('You said it best. \u201cThe Waves app makes scheduling easy.\u201d');
    expect(w('\u201cThe app is great,\u201d you said. Thanks! (our app is free.)')).toBe('\u201cThe Waves app is great,\u201d you said. Thanks! (The Waves app is free.)');
    expect(w('You said "the app works" and we agree.')).toBe('You said "the Waves app works" and we agree.');
  });
  test('the article may be "The" or "the" anywhere: only the name is checked, so no sentence test can refuse a correct reply', () => {
    const off = AppName.offAppName;
    for (const ok of [
      'You said it best. \u201cThe Waves app makes scheduling easy.\u201d',
      'You said it best. \u201cthe Waves app makes scheduling easy.\u201d',
      '\u201cThe Waves app is great,\u201d you said.',
      'Thanks. (The Waves app is free.) Glad it helps.',
      'Thanks.\n\n\u2018The Waves app\u2019 is the name.',
      'Thanks for using The Waves app, e.g. the Waves app reminders.',
      'Glad it helps. the Waves app is new.',
    ]) expect(off(ok)).toBeNull();
    // The name itself stays exact.
    expect(off('Thanks for using the waves app.')).toBe('app');
    expect(off('Thanks for using THE WAVES APP.')).toBe('APP');
  });
  test('appNameSlip (the publisher, every reply) refuses only the owner\'s never list', () => {
    const slip = AppName.appNameSlip;
    expect(slip('Thanks for using our app.')).toBe('our app');
    expect(slip('The app is great. Your mobile app too.')).toBe('The app');
    expect(slip('Try the Waves Pest Control app.')).toBe('the Waves Pest Control app');
    expect(slip('Glad the app\u2019s alerts help.')).toBe('the app');
    expect(slip('Thanks for using the waves app.')).toBe('the waves app');
    expect(slip('Thanks for using the  Waves app.')).toBe('the  Waves app');
    // A dash between clauses ends the phrase; a hyphen makes a longer word.
    expect(slip('Glad you like our app\u2014we built it for you.')).toBe('our app');
    expect(slip('Glad you like our app \u2013 we built it for you.')).toBe('our app');
    expect(AppName.offAppName('Glad you like the Waves app\u2014we built it for you.')).toBeNull();
    for (const ok of ['Glad the Waves app helps. The Waves app is free.', 'Did the Waves app store your service notes?', 'Get the Waves app on the App Store.', 'Thanks for trying our apps.', 'Our app-based reminders help.', 'Your next lawn app is Friday.', 'Happy to apply our application.']) {
      expect(slip(ok)).toBeNull();
    }
  });
  test('the verifier rejects every "app" that is not part of exactly "the Waves app"', () => {
    const g = grounding({ text: appReview });
    const verdict = (said) => Drafter.verifyReplyDetailed(good(`Hi Dana,\n\nThank you for the kind words about ${said} and Marcus.`), g);
    expect(verdict('Waves app')).toEqual({ code: 'app_name', span: 'app' });
    for (const said of ['the new Waves app', 'our app', 'the mobile app', 'the Waves Pest Control app', 'a Waves mobile app', 'an app', 'our customer app', 'the Waves customer app']) {
      expect(verdict(said)).toMatchObject({ code: 'app_name' });
    }
    expect(verdict('the Waves app')).toBeNull();
    // "Waves" and the spacing are exact: an Agent Ops draft reaches Google as written.
    expect(verdict('the waves app')).toEqual({ code: 'app_name', span: 'app' });
    expect(verdict('the  Waves app')).toEqual({ code: 'app_name', span: 'app' });
    expect(AppName.offAppName('Glad it helps. The Waves app is new, and the Waves app is free.')).toBeNull();
    // "apply" and "application" are other words; "the app stores" and the possessive are the app.
    expect(AppName.offAppName('Happy to apply our application.')).toBeNull();
    expect(AppName.offAppName('Glad the Waves app’s alerts help.')).toBeNull();
    expect(AppName.offAppName('Good news: the app stores your service notes.')).toBe('app');
    // No exceptions: every form of the word is rejected too ("apps", "app-based", every "App Store"), so the model writes the reply without it.
    expect(AppName.offAppName('Thanks for trying our apps.')).toBe('apps');
    expect(AppName.offAppName('Thanks for trying the Waves apps.')).toBe('apps');
    expect(AppName.offAppName('Thanks for letting our app store your service notes.')).toBe('app');
    expect(AppName.offAppName('Find the Waves app in the app store.')).toBe('app');
    expect(AppName.offAppName('Find the Waves app in the App Store.')).toBe('App');
    expect(AppName.offAppName('Find us in the Waves Pest Control App Store.')).toBe('App');
    expect(AppName.offAppName('Thanks for trying the app-based reminders.')).toBe('app');
    expect(AppName.offAppName('Thanks for trying the Waves app-based reminders.')).toBe('app');
    // The exact name followed by more of a word or by "store" is not the name: "the Waves app store", "the Waves App Store".
    expect(AppName.offAppName('Find us in the Waves app store.')).toBe('app');
    expect(AppName.offAppName('Find us in the Waves app Store.')).toBe('app');
    expect(AppName.offAppName('Glad it helps. Find us in the Waves App Store.')).toBe('App');
    // The span is the word alone: a hyphenated phone number after it never reaches the stored rejection details.
    expect(AppName.offAppName('Text the Waves app-941-555-0100 line.')).toBe('app');
    // Any hyphen makes a longer word, not only the ASCII one: U+2010, U+2011 (non-breaking), a slash too.
    expect(AppName.offAppName('Thanks for trying the Waves app\u2011based reminders.')).toBe('app');
    expect(AppName.offAppName('Thanks for trying the Waves app\u2010based reminders.')).toBe('app');
    expect(AppName.offAppName('Thanks for trying the Waves app/website.')).toBe('app');
    // The name before closing punctuation or at the end is the name.
    expect(AppName.offAppName('Thanks for using the Waves app; glad (and "the Waves app") it helps, the Waves app\u2026 and the Waves app')).toBeNull();
  });
  test('a draft that says "the app" is stored as "the Waves app" on the first attempt', async () => {
    const g = grounding({ text: appReview });
    mockDispatch.mockResolvedValueOnce({ ok: true, text: good('Hi Dana,\n\nThank you for the kind words about the app and Marcus.') });
    const r = await Drafter.draftReviewReply({ grounding: g, recentReplies: [] });
    expect(r).toMatchObject({ ok: true, attempts: 1, version: 'reply-v4' });
    expect(r.text).toContain('words about the Waves app and Marcus');
    expect(Drafter.verifyReplyText(r.text, g)).toBeNull();
    // A reply the model wraps in quotes: the quotes come off first, then "our app" at a paragraph start becomes "The Waves app".
    mockDispatch.mockResolvedValueOnce({ ok: true, text: `"${good('Hi Dana,\n\nThank you for the kind words about Marcus.\n\nour app is glad to help too.')}"` });
    const quoted = await Drafter.draftReviewReply({ grounding: g, recentReplies: [] });
    expect(quoted).toMatchObject({ ok: true, attempts: 1 });
    expect(quoted.text).toBe(good('Hi Dana,\n\nThank you for the kind words about Marcus.\n\nThe Waves app is glad to help too.'));
  });
  test('a draft that names the app any other way is written again, and the retry prompt says why', async () => {
    const g = grounding({ text: appReview });
    mockDispatch
      .mockResolvedValueOnce({ ok: true, text: good('Hi Dana,\n\nGlad your family finds Waves app helpful, and thank you for the kind words about Marcus.') })
      .mockResolvedValueOnce({ ok: true, text: good('Hi Dana,\n\nThank you for the kind words about the Waves app and Marcus.') });
    const r = await Drafter.draftReviewReply({ grounding: g, recentReplies: [] });
    expect(r).toMatchObject({ ok: true, attempts: 2, rejections: ['app_name'], version: 'reply-v4' });
    expect(r.rejectionDetails).toEqual([{ attempt: 1, code: 'app_name', span: 'app' }]);
    expect(r.text).toContain('words about the Waves app and Marcus');
    expect(mockDispatch.mock.calls[1][1].text).toContain('named the app wrong: write "the Waves app" word for word');
  });
});

describe('2026-09-24 P1 fix: worked/handled negation restored, compliment adjectives restored, outcome fallback widened', () => {
  test('a negated outcome the review stated is still caught: "did not work" blocks "Glad the treatment worked."', () => {
    const g = grounding({ text: 'The treatment did not work.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the treatment worked. Thanks for choosing us.'), g)).toBe('negated_review_claim');
  });
  test('a compliment the reviewer did not make is still rejected: "helpful and thorough" with no such praise in the review', () => {
    const g = grounding({ text: 'Marcus came out and finished the job.', mentionedTechNames: ['Marcus'], topics: ['technician'] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad to hear it. Our team was helpful and thorough.'), g)).toBe('unlisted_experience_claim');
  });
  test('"got much much better" licenses an outcome word the review did not literally use ("handled")', () => {
    const g = grounding({ text: 'Our ant situation got much much better.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the ants are handled.'), g)).toBeNull();
  });
  test('"under control" licenses an outcome word the review did not literally use ("handled")', () => {
    const g = grounding({ text: 'Our spider issues are under control.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the spiders are handled.'), g)).toBeNull();
  });
  test('sentence-initial gerunds from the earlier fix still pass (regression guard)', () => {
    const g = grounding({ firstName: 'Tyler', text: 'We had a cockroach problem in our kitchen from the previous owners. Adam was able to quickly find their nest and explain how he was going to take care of them.', mentionedTechNames: ['Adam'], topics: ['technician', 'pest'], forbiddenNames: ['Bob'] });
    g.allow.names = ['Tyler', 'Adam'];
    g.allow.servicePhrases = ['cockroach treatment'];
    expect(Drafter.verifyReplyText(good("Hi Tyler,\n\nGood to hear Adam found the source and explained the plan. Working around your schedule is part of the job, and we'll pass your note along."), g)).toBeNull();
    expect(Drafter.verifyReplyText(good('Hi Tyler,\n\nInheriting a cockroach problem is no fun. Glad we handled the nest. Thanks for trusting us with the cockroach treatment.'), g)).toBeNull();
  });
});

describe('2026-09-25 pre-push round: legacy labels / greedy exemption / composable service words / greeting strip / invented interactions', () => {
  test('worked/handled still need review provenance: generic praise does not license them (confirms head a3af06c106)', () => {
    const g = grounding({ text: 'Marcus was very nice and professional.', mentionedTechNames: ['Marcus'], topics: ['technician'] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad everything worked and the issue was handled.'), g)).toBe('unlisted_service_claim');
  });
  test('the greeting strip only removes a recognized greeting word, not the body\'s first comma (2026-09-25 P2 fix)', () => {
    // A manual prior reply with no greeting word at all: its real opening
    // must survive untouched for the comparison, not get truncated at its
    // first (mid-sentence) comma as if that were a greeting boundary.
    const manual = 'Thanks for choosing us for pest control, we always try to help fast.';
    const draft = good('Hi Dana,\n\nThanks for choosing us for pest control, glad the ants are finally gone from your kitchen.');
    expect(Drafter.verifyReplyText(draft, grounding(), { recentReplies: [manual] })).toBe('repetitive_opening');
  });
  test('a no-text, no-account review invents no interaction: "visit went smoothly" is rejected', () => {
    const g = grounding({ text: '', mentionedTechNames: [], topics: [], account: null });
    expect(Drafter.verifyReplyText(good('Hello there,\n\nGlad the visit went smoothly.'), g)).toBe('unlisted_experience_claim');
  });
  test('the same no-text body passes once account facts exist (something DOES prove a relationship)', () => {
    const g = grounding({ text: '', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hello there,\n\nGlad the visit went smoothly.'), g)).toBeNull();
  });
  test('a text review still licenses ordinary visit language even with no account facts', () => {
    const g = grounding({ text: 'Adam explained everything.', mentionedTechNames: ['Adam'], topics: ['technician'], account: null });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the visit went well.'), g)).toBeNull();
  });
  test('a TEXT review that NEGATES an interaction still blocks the un-negated claim (2026-09-25 P1 fix, pre-push round 3)', () => {
    const g = grounding({ text: 'He never explained anything and did not answer my questions.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad we explained everything and answered your questions.'), g)).toBe('negated_review_claim');
  });
  test('the same root, un-negated in the review, passes', () => {
    const g = grounding({ text: 'Adam explained everything clearly.', mentionedTechNames: ['Adam'], topics: ['technician'] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad Adam explained everything.'), g)).toBeNull();
  });
  test('a root the review never mentions at all is left alone (ordinary prose)', () => {
    const g = grounding({ text: 'Great service', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the visit went well.'), g)).toBeNull();
  });
});

describe('2026-09-25 pre-push round 2: subject-scoped outcome fallback / opener allowlist / phrase punctuation / membership claims', () => {
  test('the outcome fallback is subject-scoped: an unrelated account phrase cannot borrow the review\'s outcome elsewhere', () => {
    const g = grounding({ text: 'The ants are gone.', mentionedTechNames: [], topics: [] });
    g.allow.servicePhrases = ['cockroach treatment'];
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the Cockroach Treatment worked so well.'), g)).toBe('unlisted_service_claim');
  });
  test('"Glad the ants are handled" passes: the review states an outcome about the SAME subject (ants)', () => {
    const g = grounding({ text: 'Our ant situation got much much better.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the ants are handled.'), g)).toBeNull();
  });
  test('"Glad the spiders are handled" passes: the review states an outcome about the SAME subject (spiders)', () => {
    const g = grounding({ text: 'Our spider issues are under control.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the spiders are handled.'), g)).toBeNull();
  });
  test('resolution paraphrases (behind you / history / thing of the past) are subject-scoped the same way (2026-09-25 round-3 P1 fix)', () => {
    const g1 = grounding({ text: 'The ants are gone.', mentionedTechNames: [], topics: [] });
    g1.allow.servicePhrases = ['cockroach treatment'];
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the Cockroach Treatment is history.'), g1)).toBe('unlisted_service_claim');
    const g2 = grounding({ text: 'The ants are gone.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the ants are history.'), g2)).toBeNull();
  });
  test('the sentence-initial pass is now purely the ORDINARY_OPENERS allowlist: Working/Inheriting pass, surnames that happen to end in -ing do not (2026-09-25 P1 fix)', () => {
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nWorking around your schedule is part of the job.'), grounding())).toBeNull();
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nInheriting a mess is no fun, but we are glad to help.'), grounding())).toBeNull();
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nSterling around your property can help with ants.'), grounding())).toBe('unlisted_name');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nHarding around your property can help with ants.'), grounding())).toBe('unlisted_name');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nSentricon around your property can help with ants.'), grounding())).toBe('unlisted_name');
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nJenkins around your property can help with ants.'), grounding())).toBe('unlisted_name');
  });
  test('service-phrase spans match names joined by "&" or a hyphen, not just plain whitespace (2026-09-25 P2 fix)', () => {
    const g1 = grounding({ text: 'Great service.', mentionedTechNames: [], topics: [] });
    g1.allow.servicePhrases = ['flea tick treatment'];
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad you chose the flea & tick treatment.'), g1)).toBeNull();
    const g2 = grounding({ text: 'Great service.', mentionedTechNames: [], topics: [] });
    g2.allow.servicePhrases = ['one time pest control'];
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad you chose the one-time pest control for your home.'), g2)).toBeNull();
  });
  test('membership/plan claims are sourced ONLY by the review\'s own words — a recurring account alone is not enough (2026-09-25 round-3 fix)', () => {
    const gNoAccount = grounding({ text: 'Great service.', mentionedTechNames: [], topics: [], account: null });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nThanks for choosing our membership plan.'), gNoAccount)).toBe('unlisted_service_claim');
    // Two completed visits alone label an account "recurring" — no plan
    // evidence at all — so that relationship fact must not license this.
    const gRecurring = grounding({ text: 'Great service.', mentionedTechNames: [], topics: [], account: { relationship: 'recurring', tenure: 'established', serviceCategories: ['pest control'], city: null } });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nThanks for choosing our membership plan.'), gRecurring)).toBe('unlisted_service_claim');
    // The review's own words still source it.
    const gReviewSaysIt = grounding({ text: 'We love our membership plan with Waves.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nThanks for choosing our membership plan.'), gReviewSaysIt)).toBeNull();
  });
  test('"explained the plan" is ordinary prose — bare "plan" is not a claim', () => {
    const g = grounding({ text: 'Adam explained everything.', mentionedTechNames: ['Adam'], topics: ['technician'] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad Adam explained the plan.'), g)).toBeNull();
  });
});

describe('2026-09-25 pre-push round 4: results restored, explain/answered/communicat* back under EXPERIENCE_CLAIM_RE', () => {
  test('"results" needs review provenance (P1)', () => {
    const g = grounding({ text: 'Great company and friendly people.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad you saw such positive results.'), g)).toBe('unlisted_service_claim');
    const g2 = grounding({ text: 'Great results with the ant problem.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad you saw such positive results.'), g2)).toBeNull();
  });
  test('explain/answered/communicat* now need review provenance the same way every other EXPERIENCE_CLAIM_RE term does (P1)', () => {
    const generic = grounding({ text: 'Great company and friendly people.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nWe explained everything clearly.'), generic)).toBe('unlisted_experience_claim');
    const g2 = grounding({ text: 'Adam explained everything.', mentionedTechNames: ['Adam'], topics: ['technician'] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad Adam explained it all.'), g2)).toBeNull();
    const g3 = grounding({ text: 'He never explained anything.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad we explained it.'), g3)).toBe('negated_review_claim');
  });
  test('"visit" stays out of EXPERIENCE_CLAIM_RE — a text review still licenses ordinary visit language', () => {
    const g = grounding({ text: 'Great company and friendly people.', mentionedTechNames: [], topics: [] });
    expect(Drafter.verifyReplyText(good('Hi Dana,\n\nGlad the visit went well.'), g)).toBeNull();
  });
});

describe('draftReviewReply — fallback ladder', () => {
  test('accepts a clean first draft and reports mode/version', async () => {
    mockDispatch.mockResolvedValueOnce({ ok: true, text: CLEAN });
    const r = await Drafter.draftReviewReply({ grounding: grounding(), recentReplies: [] });
    expect(r.ok).toBe(true);
    expect(r.text).toBe(CLEAN);
    expect(r.mode).toBe('tech_praise');
    expect(r.version).toBe(Drafter.REPLY_VERSION);
    expect(r.attempts).toBe(1);
    // Rules ride the system channel; the review rides the user channel.
    const payload = mockDispatch.mock.calls[0][1];
    expect(payload.system).toContain('HARD RULES');
    expect(payload.text).toContain('Review text:');
    expect(payload.system).not.toContain('ants in the kitchen');
  });
  test('retries with every prior violation and its words named, withholds account facts from attempt 3, then parks as verifier_reject (no template)', async () => {
    mockDispatch
      .mockResolvedValueOnce({ ok: true, text: good('Hi Dana, Marcus and Tyler are glad the ants are gone from your kitchen.') })
      .mockResolvedValueOnce({ ok: true, text: good('Hi Dana, call 941-555-1212 about the ants Marcus treated.') })
      .mockResolvedValueOnce({ ok: true, text: good('Hi Dana, our records show Marcus treated the ants for you.') })
      .mockResolvedValueOnce({ ok: true, text: good('Hi Dana, Marcus says the ants are gone for good from your kitchen.') });
    const r = await Drafter.draftReviewReply({ grounding: grounding(), recentReplies: [] });
    // 2026-09-24 owner ruling: a template reply is worse than a parked row —
    // every ladder attempt rejected means ok:false, never a canned last rung.
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('verifier_reject');
    expect(r.text).toBeUndefined();
    expect(r.rejections).toEqual(['forbidden_name', 'phone', 'private_channel', 'banned_phrase']);
    expect(r.rejectionDetails.map((d) => d.span)).toEqual([null, null, 'our records', null]);
    expect(r.rejectionDetails.every((d) => d.text === undefined && d.promptSpan === undefined)).toBe(true);
    expect(r.attempts).toBe(4);
    // Attempt 2 names the first violation with its words; attempt 4 lists all three prior ones.
    expect(mockDispatch.mock.calls[1][1].text).toContain('PREVIOUS ATTEMPTS WERE REJECTED');
    expect(mockDispatch.mock.calls[1][1].text).toContain('named a technician the reviewer did not name (the words: "tyler")');
    expect(mockDispatch.mock.calls[3][1].text).toContain('attempt 1:');
    expect(mockDispatch.mock.calls[3][1].text).toContain('attempt 2: contained a phone number (the words: "941-555-1212")');
    expect(mockDispatch.mock.calls[3][1].text).toContain('attempt 3:');
    expect(mockDispatch.mock.calls[3][1].text).toContain('(the words: "our records")');
    // Attempts 3 and 4 are review-only: no account facts in the user text.
    expect(mockDispatch.mock.calls[1][1].text).toContain('PUBLIC-SAFE ACCOUNT FACTS');
    expect(mockDispatch.mock.calls[2][1].text).toContain('ACCOUNT FACTS: none available');
    expect(mockDispatch.mock.calls[3][1].text).toContain('ACCOUNT FACTS: none available');
  });
  test('every rejected draft is re-verified the same way: a low rating still parks, and the row reports every rejection', async () => {
    mockDispatch.mockResolvedValue({ ok: true, text: good('Hi Dana, Marcus and Tyler are glad the ants are gone from your kitchen.') });
    const r = await Drafter.draftReviewReply({ grounding: grounding({ rating: 3 }), recentReplies: [] });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('verifier_reject');
    expect(r.attempts).toBe(4);
    expect(r.rejectionDetails).toHaveLength(4);
    expect(r.rejectionDetails[0]).toEqual({ attempt: 1, code: 'forbidden_name', span: null });
    // The opening span starts with the greeting name: redacted from stored details (GitHub r2 P1).
    const recentSameOpening = [good('Hi Priya,\n\nGlad Marcus got out fast and the ants are staying out of your kitchen. Thanks.')];
    const rep = Drafter.verifyReplyDetailed(CLEAN, grounding(), { recentReplies: recentSameOpening });
    expect(rep.code).toBe('repetitive_opening');
    mockDispatch.mockReset();
    mockDispatch.mockResolvedValue({ ok: true, text: CLEAN });
    const r2 = await Drafter.draftReviewReply({ grounding: grounding({ rating: 3 }), recentReplies: recentSameOpening });
    expect(r2.rejectionDetails.every((d) => d.code === 'repetitive_opening' && d.span === null)).toBe(true);
    // A reviewer named for a month is greeted by name, not flagged as a date claim (GitHub r4 P1);
    // and a date_claim span elsewhere is never stored (allowlist of phrase-class codes only).
    const gm = grounding({ firstName: 'April', text: 'Marcus came out fast and the ants are gone.', mentionedTechNames: ['Marcus'] });
    gm.allow.names = ['April', 'Marcus'];
    expect(Drafter.verifyReplyText(good('Hi April, glad Marcus got out fast and the ants are gone from your place.'), gm)).toBeNull();
    const dated = Drafter.verifyReplyDetailed(good('Hi April, glad Marcus got out fast on Monday and the ants are gone.'), gm);
    expect(dated).toMatchObject({ code: 'date_claim', span: 'Monday' });
    mockDispatch.mockReset();
    mockDispatch.mockResolvedValue({ ok: true, text: good('Hi April, glad Marcus got out fast on Monday and the ants are gone.') });
    const r3 = await Drafter.draftReviewReply({ grounding: { ...gm, review: { ...gm.review, rating: 3 } }, recentReplies: [] });
    expect(r3.rejectionDetails.every((d) => d.code === 'date_claim' && d.span === null)).toBe(true);
    // Only the greeting is exempt from the date scan: a second comma on the first line does not widen it (GitHub r5 P2).
    expect(Drafter.verifyReplyDetailed(good('Hi Dana, today, thanks for the review and your support from Marcus.'), grounding())).toMatchObject({ code: 'date_claim' });
    // A banned-phrase span can absorb any name (BANNED_RE spans intervening words), so it is never stored
    // (GitHub r5/r6 + pre-push P1s); the retry prompt still sees the exact words.
    const banned = good('Hi Dana,\n\nGlad Marcus got the ants. Please give Jane and Marcus five stars.');
    expect(Drafter.verifyReplyDetailed(banned, grounding()).span).toMatch(/Jane/);
    mockDispatch.mockReset();
    mockDispatch.mockResolvedValue({ ok: true, text: banned });
    const r4 = await Drafter.draftReviewReply({ grounding: grounding({ rating: 3 }), recentReplies: [] });
    expect(r4.rejectionDetails[0]).toEqual({ attempt: 1, code: 'banned_phrase', span: null });
    const prompts = mockDispatch.mock.calls.map((c) => c[1].text);
    expect(prompts.some((p) => p.includes('give Jane and Marcus five stars'))).toBe(true);
    // A fixed-vocabulary span is stored as-is.
    mockDispatch.mockReset();
    mockDispatch.mockResolvedValue({ ok: true, text: good('Hi Dana,\n\nGlad Marcus got the ants. That made our day.') });
    const r5 = await Drafter.draftReviewReply({ grounding: grounding({ rating: 3 }), recentReplies: [] });
    expect(r5.rejectionDetails[0]).toEqual({ attempt: 1, code: 'stock_phrase', span: 'made our day' });
  });
  test('the first prompt names the reviewer phrases the reply may not echo, and the relationship rule', () => {
    const g = grounding({ text: 'If you want to be bug free call Marcus, absolutely the best pest control around.', account: null });
    expect(Drafter.reviewEchoBans(g.review.text)).toEqual(expect.arrayContaining(['free', 'best']));
    const text = Drafter.buildUserText(g, [], null);
    expect(text).toContain('DO NOT USE these words');
    expect(text).toContain('"free"');
    expect(text).toContain('RELATIONSHIP WORDING: none.');
    const rec = Drafter.buildUserText(grounding(), [], null);
    expect(rec).toContain('RELATIONSHIP WORDING ALLOWED: recurring, regular');
    expect(Drafter.buildUserText(grounding(), [], null)).not.toContain('DO NOT USE these words');
  });
  test('possessives of allowed names, sentence-initial inflections of review words, and lowercase dual-use greeting names are prose', () => {
    expect(Drafter.verifyReplyText(good("Hi Dana, Marcus's name comes up a lot, and the ants are gone from your kitchen."), grounding())).toBeNull();
    expect(Drafter.verifyReplyText(good("Hi Dana, Kevin's name comes up a lot, and the ants are gone from your kitchen."), grounding())).toBe('unlisted_name');
    const g = grounding({ text: 'Adam was on-time, professional, super helpful in helping me with my ant problems.', mentionedTechNames: ['Adam'], topics: ['technician'] });
    g.allow.names = ['Dana', 'Adam'];
    expect(Drafter.verifyReplyText(good('Hi Dana, glad Adam was on time. Ants are stubborn, so we will keep at it.'), g)).toBeNull();
    // The inflection pass still needs an ordinary-word follower (GitHub r3): a surname that inflects a review word is a name.
    const gfld = grounding({ text: 'Marcus treated the field behind the house and the ants are gone.' });
    expect(Drafter.verifyReplyText(good('Hi Dana, glad the ants are gone. Fields did a great job alongside Marcus.'), gfld)).toBe('unlisted_name');
    expect(Drafter.verifyReplyText(good('Hi Dana, glad the ants are gone. Fields are tough in this heat, and Marcus knows it.'), gfld)).toBeNull();
    expect(Drafter.verifyReplyText(good('Hi Dana, glad Adam helped. Someone will pass your note along to him.'), g)).toBeNull();
    // An inflection that is also a known name still needs provenance.
    const gb = grounding({ text: 'Marcus and the whole team got the ants out of the kitchen.', forbiddenNames: ['Teams'] });
    expect(Drafter.verifyReplyText(good('Hi Dana, glad the ants are out. Teams will hear about it from Marcus.'), gb)).toBe('forbidden_name');
    // A prior reviewer greeted as Bill leaks only as a name.
    const recent = [good('Hi Bill, glad the wasps are handled.')];
    expect(Drafter.verifyReplyText(good('Hi Dana, no surprise bill from Marcus, and the ants are gone from your kitchen.'), grounding(), { recentReplies: recent })).toBeNull();
    expect(Drafter.verifyReplyText(good('Hi Dana, Bill and Marcus are glad the ants are gone from your kitchen.'), grounding(), { recentReplies: recent })).toBe('forbidden_name');
    // Outside a prose context a lowercase dual-use word is still a name (pre-push r2).
    expect(Drafter.verifyReplyText(good('Hi Dana, bill did the ants with Marcus and they are gone from your kitchen.'), grounding(), { recentReplies: recent })).toBe('forbidden_name');
    expect(Drafter.verifyReplyText(good('Hi Dana, glad Marcus got the ants; frank did the follow-up and they are gone.'), grounding())).toBe('unlisted_name');
    expect(Drafter.verifyReplyText(good('Hi Dana, to be frank, Marcus earned this one, and the ants are gone from your kitchen.'), grounding())).toBeNull();
    // A possessive or preposition is a name slot, not prose (GitHub r1): an unmentioned tech Pat must not be attributed.
    const gp = grounding({ forbiddenNames: ['Pat'] });
    expect(Drafter.verifyReplyText(good('Hi Dana, our pat made sure the ants are gone from your kitchen with Marcus.'), gp)).toBe('forbidden_name');
    expect(Drafter.verifyReplyText(good('Hi Dana, with pat on the job the ants are gone from your kitchen. Marcus says thanks.'), gp)).toBe('forbidden_name');
    // Contexts are per word (GitHub r2): "the pat" is not prose, "the bill" is; "good frank" is not, "be frank" is.
    expect(Drafter.verifyReplyText(good('Hi Dana, the pat handled the ants with Marcus and they are gone from your kitchen.'), gp)).toBe('forbidden_name');
    // Every occurrence must be prose (pre-push r10): a second, bare occurrence still leaks.
    const gs = grounding({ forbiddenNames: ['Bill'] });
    expect(Drafter.verifyReplyText(good('Hi Dana, no surprise bill for the ants; bill and Marcus got them out of your kitchen.'), gs)).toBe('forbidden_name');
    expect(Drafter.verifyReplyText(good('Hi Dana, no surprise bill for the ants, and Marcus got them out of your kitchen.'), gs)).toBeNull();
    const gf = grounding({ forbiddenNames: ['Frank'] });
    expect(Drafter.verifyReplyText(good('Hi Dana, the good frank got the ants with Marcus and they are gone from your kitchen.'), gf)).toBe('forbidden_name');
  });
  test('dual-use first names in prose are not treated as introduced names', () => {
    const g = grounding({ text: 'Adam was on time and helpful with my ant problems.', mentionedTechNames: ['Adam'], topics: ['technician'] });
    g.allow.names = ['Dana', 'Adam'];
    expect(Drafter.verifyReplyText(good('Hi Dana, glad Adam was the right guy for the ant problems. We will pass that along.'), g)).toBeNull();
    expect(Drafter.verifyReplyText(good('Hi Dana, glad Adam helped with the ant problems. We will make sure kevin hears it.'), g)).toBe('unlisted_name');
  });
  test('provider outage surfaces as provider_unavailable; no template posts even for a 4-5 star review (2026-09-24: template reply removed)', async () => {
    mockDispatch.mockResolvedValueOnce({ ok: false, reason: 'all_failed' });
    const r = await Drafter.draftReviewReply({ grounding: grounding(), recentReplies: [] });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('provider_unavailable');
    expect(r.fallbackText).toBeUndefined();
    expect(r.text).toBeUndefined();
    mockDispatch.mockResolvedValueOnce({ ok: false, reason: 'all_failed' });
    const low = await Drafter.draftReviewReply({ grounding: grounding({ rating: 3 }), recentReplies: [] });
    expect(low.ok).toBe(false);
    expect(low.reason).toBe('provider_unavailable');
    expect(low.fallbackText).toBeUndefined();
  });
  test('a quoted draft is normalized before verification', async () => {
    mockDispatch.mockResolvedValueOnce({ ok: true, text: `"${CLEAN}"` });
    const r = await Drafter.draftReviewReply({ grounding: grounding(), recentReplies: [] });
    expect(r.ok).toBe(true);
    expect(r.text).toBe(CLEAN);
  });
  test('system prompt warns against verifier-rejected praise words, bare kind, and unmentioned service terms', () => {
    const prompt = Drafter.buildSystemPrompt('service_quality', grounding());
    expect(prompt).toMatch(/Never add praise adjectives or visit actions/i);
    expect(prompt).toMatch(/Never use the word "kind"/i);
    expect(prompt).toMatch(/Never add standalone service words/i);
    expect(prompt).toMatch(/echo that service naturally once/i);

    const lowPrompt = Drafter.buildSystemPrompt('low_rating', grounding({ rating: 1, text: 'Still ants.' }));
    expect(lowPrompt).not.toMatch(/echo that service naturally once/i);
  });
});
