// PAN redaction guard (card-on-file spec Phase 0). Unit tests for the
// Luhn-gated scrubber plus the processor's three-artifact wrapper
// (transcript string + diarized segments + contact-pass stream).

const { luhnValid, scrubPans, scrubPansDetailed, scrubSegments, createEditTracker, scrubPansTracked, trackedEditList } = require('../utils/pan-scrub');

// The processor's wrapper is exercised via the _test export (harness
// convention — see call-transcription-hallucination-guard.test.js).
jest.mock('../models/db', () => {
  const mock = jest.fn(() => { throw new Error('db not expected in this suite'); });
  mock.fn = { now: jest.fn() };
  mock.raw = jest.fn();
  return mock;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { scrubTranscriptArtifacts, scrubStructuredTranscript } = require('../services/call-recording-processor')._test;

// Luhn-valid fixtures: standard Stripe test PANs.
const VISA16 = '4242424242424242';
const VISA13 = '4222222222222';
const AMEX15 = '378282246310005';
const INVALID16 = '4242424242424241';

describe('luhnValid', () => {
  it('accepts valid 13/15/16-digit PANs', () => {
    expect(luhnValid(VISA16)).toBe(true);
    expect(luhnValid(VISA13)).toBe(true);
    expect(luhnValid(AMEX15)).toBe(true);
  });
  it('rejects invalid checksums, wrong lengths, non-digits', () => {
    expect(luhnValid(INVALID16)).toBe(false);
    expect(luhnValid('4242')).toBe(false);
    expect(luhnValid('42424242424242424242')).toBe(false); // 20 digits
    expect(luhnValid('4242-4242')).toBe(false);
    expect(luhnValid(null)).toBe(false);
  });
});

describe('scrubPans — numeric forms', () => {
  it('masks a contiguous 16-digit PAN to last4', () => {
    expect(scrubPans(`my card is ${VISA16} okay`))
      .toBe('my card is [card ending 4242] okay');
  });
  it('masks spaced and dashed groupings', () => {
    expect(scrubPans('card 4242 4242 4242 4242 exp 12/28'))
      .toBe('card [card ending 4242] exp 12/28');
    expect(scrubPans('card 4242-4242-4242-4242.'))
      .toBe('card [card ending 4242].');
  });
  it('masks 13-digit and 15-digit (Amex) PANs', () => {
    expect(scrubPans(`visa ${VISA13} end`)).toBe('visa [card ending 2222] end');
    expect(scrubPans(`amex 3782 822463 10005 end`)).toBe('amex [card ending 0005] end');
  });
  it('leaves Luhn-invalid runs untouched', () => {
    const s = `ref number ${INVALID16} on file`;
    expect(scrubPans(s)).toBe(s);
  });
  it('leaves phone numbers and short/long digit runs untouched', () => {
    const s = 'call me at 941-555-1234 or (941) 555-9876, order 123456789012, tracking 42424242424242424242';
    expect(scrubPans(s)).toBe(s);
  });
  it('masks multiple PANs independently', () => {
    const r = scrubPansDetailed(`first ${VISA16} then ${AMEX15}`);
    expect(r.text).toBe('first [card ending 4242] then [card ending 0005]');
    expect(r.count).toBe(2);
  });

  // Codex #2676 round-1 P1: PAN read back-to-back with expiry/CVV must not
  // survive because the COMBINED run fails Luhn.
  describe('PAN with adjacent expiry/CVV digits', () => {
    it('masks the PAN and absorbs a trailing spoken-style expiry pair', () => {
      expect(scrubPans('card 4242 4242 4242 4242 12 28 thanks'))
        .toBe('card [card ending 4242] [code removed] thanks');
    });
    it('masks the PAN and absorbs a trailing CVV group', () => {
      expect(scrubPans(`number ${VISA16} 123 end`))
        .toBe('number [card ending 4242] [code removed] end');
    });
    it('masks the PAN and absorbs expiry + CVV together', () => {
      expect(scrubPans('4242 4242 4242 4242 12 28 123'))
        .toBe('[card ending 4242] [code removed]');
    });
    it('still ignores adjacent PHONE numbers (no 13–19 group span exists)', () => {
      const s = 'numbers 9415551234 9415559876 on file';
      expect(scrubPans(s)).toBe(s);
    });
    it('rejects non-card issuer prefixes even when Luhn-valid', () => {
      // 79927398713 is the classic Luhn example but 11 digits; build a
      // Luhn-valid 16-digit starting with 9 (not a card IIN): 9999999999999995
      expect(luhnValid('9999999999999995')).toBe(true);
      const s = 'ref 9999999999999995 code';
      expect(scrubPans(s)).toBe(s);
    });
  });

  // Codex #2676 round-2/3: provider punctuation at pauses must not break
  // the run into unmatchable islands.
  describe('punctuation separators', () => {
    it('masks a comma-separated readback', () => {
      expect(scrubPans('card 4242, 4242, 4242, 4242, thanks'))
        .toBe('card [card ending 4242], thanks');
    });
    it('masks a period-separated readback', () => {
      expect(scrubPans('4242. 4242. 4242. 4242.'))
        .toBe('[card ending 4242].');
    });
    it('masks a spaced-dash readback (" - " between groups)', () => {
      expect(scrubPans('card 4242 - 4242 - 4242 - 4242 end'))
        .toBe('card [card ending 4242] end');
    });
    it('masks a readback bridged by a mid-run diarization label (round 5)', () => {
      const r = scrubPansDetailed('Caller: 4242 4242\nCaller: 4242 4242 ok');
      expect(r.count).toBe(1);
      expect(r.text).not.toContain('4242 4242');
      expect(r.text).toContain('[card ending 4242]');
    });
    it('the digit inside "Speaker 1:" never poisons the bridged Luhn stream (round 6)', () => {
      const r = scrubPansDetailed('Speaker 1: 4242 4242\nSpeaker 1: 4242 4242');
      expect(r.count).toBe(1);
      expect(r.text).not.toContain('4242 4242');
      expect(r.text).toContain('[card ending 4242]');
      // And a label digit alone never starts a run that misaligns masking.
      const r2 = scrubPansDetailed(`Speaker 1: ${VISA16} thanks`);
      expect(r2.text).toBe('Speaker 1: [card ending 4242] thanks');
    });
  });

  // Codex #2676 round-3 P2: IIN-aware length priority — an Amex (native 15)
  // followed by code digits must never mask as a 16 that swallows a code
  // digit into the displayed last4.
  it('prefers the Amex-native 15 over a 16 window that would eat a code digit', () => {
    expect(scrubPans(`amex ${AMEX15} 234 end`))
      .toBe('amex [card ending 0005] [code removed] end');
  });

  // Codex #2676 round-2 P1: a code-shaped tail whose concatenation with the
  // PAN happens to ALSO pass Luhn must never leak into the last4 mask —
  // PAN-length priority picks the real 16 before the colliding 19.
  it('prefers the real 16-digit PAN over a Luhn-colliding 19-digit span', () => {
    // Find a 3-digit tail that makes the combined 19 digits Luhn-valid.
    let collidingTail = null;
    for (let t = 0; t < 1000; t += 1) {
      const tail = String(t).padStart(3, '0');
      if (luhnValid(`${VISA16}${tail}`)) { collidingTail = tail; break; }
    }
    expect(collidingTail).not.toBeNull();
    expect(scrubPans(`card ${VISA16} ${collidingTail} ok`))
      .toBe('card [card ending 4242] [code removed] ok');
  });

  // Codex #2676 round-2 P2: dictated phone numbers in area/exchange/line
  // groups feed contact extraction — a Luhn coincidence must never eat them.
  describe('NANP phone-block protection', () => {
    it('never masks grouped phone numbers', () => {
      const s = 'call 239 555 1234 239 555 9876 anytime';
      expect(scrubPans(s)).toBe(s);
    });
    it('locks the country-code "1" prefix with the phone block', () => {
      const s = 'reach me at 1 941 555 1234 or 1 941 555 9876';
      expect(scrubPans(s)).toBe(s);
    });
    it('still masks a card that FOLLOWS a grouped phone in the same run', () => {
      expect(scrubPans(`239 555 1234 ${VISA16}`))
        .toBe('239 555 1234 [card ending 4242]');
    });
    it('never absorbs a trailing phone block as expiry/CVV', () => {
      expect(scrubPans(`${VISA16} 239 555 9876`))
        .toBe('[card ending 4242] 239 555 9876');
    });
  });
});

describe('scrubPans — spoken-digit form', () => {
  const SPOKEN_VISA = 'four two four two four two four two four two four two four two four two';
  it('masks a 16-word spoken PAN (Luhn-valid)', () => {
    expect(scrubPans(`Caller: it's ${SPOKEN_VISA} okay?`))
      .toBe("Caller: it's [card ending 4242] okay?");
  });
  it('accepts "oh" as zero', () => {
    // 378282246310005 spoken, with "oh" for the zeros.
    const amexSpoken = 'three seven eight two eight two two four six three one oh oh oh five';
    expect(scrubPans(`amex ${amexSpoken} thanks`)).toBe('amex [card ending 0005] thanks');
  });
  it('leaves short spoken digit runs (phone numbers) untouched', () => {
    const s = 'nine four one five five five one two three four';
    expect(scrubPans(s)).toBe(s);
  });
  it('leaves Luhn-invalid spoken runs untouched', () => {
    const s = 'one one one one one one one one one one one one one one one one';
    expect(scrubPans(s)).toBe(s);
  });
  it('masks a spoken PAN with trailing spoken expiry/CVV (prefix window)', () => {
    const spoken = 'four two four two four two four two four two four two four two four two one two two eight one two three';
    expect(scrubPans(`Caller: ${spoken}`)).toBe('Caller: [card ending 4242] [code removed]');
  });

  // Codex #2676 round-3 P2: two dictated callback numbers read as words must
  // never be eaten by a Luhn coincidence — the spoken twin of the numeric
  // phone-lock. A real card + valid expiry that HAPPENS to parse as phones
  // still masks (the MMYY tail check breaks the tie).
  describe('spoken NANP protection', () => {
    it('leaves two spoken phone numbers untouched', () => {
      const phones = 'two three nine five five five one two three four two three nine five five five nine eight seven six';
      expect(scrubPans(phones)).toBe(phones);
    });
    it('leaves phone pairs alone even when the tail is MMYY-shaped (weak IIN loses to phones — round 4)', () => {
      // Codex round-4 example: 239-555-1234 then 305-234-0123 — fully NANP,
      // and the final 0123 would pass the MMYY check; the weak 2xx prefix
      // means phones win regardless of any Luhn coincidence.
      const phones = 'two three nine five five five one two three four three zero five two three four zero one two three';
      expect(scrubPans(phones)).toBe(phones);
    });
    it('still masks a strong-IIN spoken card + valid expiry that also parses as phones', () => {
      // 4242… parses as NANP (424 exchange 242…), but the prefix is a strong
      // Visa IIN and the trailing 12 28 is a real MMYY — the card wins.
      const spoken = 'four two four two four two four two four two four two four two four two one two two eight';
      expect(scrubPans(spoken)).toBe('[card ending 4242] [code removed]');
    });
    it('masks a spoken readback wrapped across a provider line break (round 4)', () => {
      const wrapped = 'four two four two four two four two\nfour two four two four two four two';
      expect(scrubPans(wrapped)).toBe('[card ending 4242]');
    });
    it('masks a NUMERIC readback with a filler between groups (gemini-transcribe-1 wrote a paused card this way)', () => {
      for (const said of ['4111 1111 uh 1111 1111', '4111, 1111, um, uh, 1111, 1111', '4111 1111 uhm... 1111 1111', 'It is 4111 1111 uh 1111 1111 expires 04/29.']) {
        const r = scrubPansDetailed(said);
        expect(r.count).toBe(1);
        expect(r.text).toContain('[card ending 1111]');
        expect(r.text).not.toMatch(/\d{4}[ ,]+\d{4}/);
      }
      // A false start before the filler must not unmask the full card after it, and vice versa.
      for (const said of ['411 111, uh, 4111 1111 1111 1111', '4111 1111 1111 1111 um 411 111 1111', '941 555 0142 uh 4111 1111 1111 1111', '4111, uh, 4111 1111 1111 1111', '4111, uh, 4111 1111 uh 1111 1111', 'zero uh 4111 1111 1111 1111', '407555, um, 4111 1111 uh 1111 1111', `four one, uhm, four ${'one '.repeat(15)}`]) {
        const r = scrubPansDetailed(said);
        expect(r.count).toBe(1);
        expect(r.text).toContain('[card ending 1111]');
        expect(r.text).not.toContain('1111 1111');
      }
      expect(scrubPansDetailed('4111 1111 uh 1111 1111 12 28 1 2 3').text).toBe('[card ending 1111] [code removed]');
      expect(scrubPansDetailed('4111 1111 uh 1111 1111123').text).toBe('[card ending 1111] [code removed]');
      expect(scrubPansDetailed('4242 4242 uh 4242 4242 12/28 103').text).toBe('[card ending 4242] [code removed]');
      for (const said of ['4242 4242 uh 4242... 4242', '4242 4242... 4242 4242']) expect(scrubPansDetailed(said).text).toBe('[card ending 4242]');
      for (const said of ['4242 4242 uh 4242 4242, um, 12/28 123', '4242 4242 uh 4242 4242 uh 12/28 um 123', '4242 4242 uh 4242 424212/28 123', '4242 4242 uh 4242 424212/28123', '4242 4242 uh 4242 42421228123', '4242 4242 uh 4242 4242 1228 um 123', '4242 4242 uh 4242 4242 12/28123', '4242 4242 uh 4242 4242, um, 12/28 1 2 3', '4242 4242 4242 4242, um, 12/28 123']) {
        expect(scrubPansDetailed(said).text).toBe('[card ending 4242] [code removed]');
      }
      expect(scrubPansDetailed('3782 um 822463 10005').text).toBe('[card ending 0005]');
      // Phone corrections (these join to a number that passes the card check), phones and addresses stay:
      // a hit here would delete the recording.
      expect(scrubPansDetailed('3782 uh 822463 10005 1/2028 1 2 3 4').text).toBe('[card ending 0005] [code removed]');
      // Never hides less than the text read as it stands (a false start right before the card).
      for (const said of ['411 111, 5387-2176-9447-3630, 12/28 1 2 3', '4242, um, 4242-4242 4242-4242123']) expect(scrubPansDetailed(said).count).toBe(1);
      expect(scrubPansDetailed('4242, um, 4242-4242 4242-4242123').text).toBe('4242, um, [card ending 4242] [code removed]');
      // A phone number after the card is not its expiry and code.
      for (const phone of ['941 555 0142', '239 555 0142', '9415550142']) expect(scrubPansDetailed(`4242 4242 uh 4242 4242 um ${phone}`).text).toBe(`[card ending 4242] um ${phone}`);
      for (const kept of ['4075 5501 uh 4075550100', '4075 5501 uh 4075 5501 00', 'My phone and ZIP are 3475550104, um, 34293', '40755501, uh, 4075550100', 'My number is 40755501, uh, 40755501 00', '4 0 7 5 5 5 0 1, uh, 4 0 7 5 5 5 0 1 0 0', 'My number is 407555, um, 4075550101', '407 555, um, 407 555 0101', '239 555 uh 239 555 0142', '5 6 1 3 9 8 6 2 4 9 uh 5 6 1 3 9 8 6 2 4 9', '2-3-9-1-3-0-0-3-7-0 um 2-3-9-1-3-0-0-3-7-0']) {
        expect(scrubPansDetailed(kept)).toEqual({ text: kept, count: 0 });
      }
      for (const kept of ['941 555 uh 0142', 'call 941 555 0142 um 941 555 0143', '4127 uh Marlin Perch Lane 34293']) {
        expect(scrubPansDetailed(kept)).toEqual({ text: kept, count: 0 });
      }
    });

    it('masks a spoken readback with fillers between groups (round 5 — the prompt preserves "um"/"uh")', () => {
      const withFillers = 'four two four two um four two four two uh four two four two four two four two';
      expect(scrubPans(`Caller: ${withFillers} thanks`)).toBe('Caller: [card ending 4242] thanks');
    });
  });
});

describe('scrubSegments — diarized-segment scrub with cross-boundary bridging (round 5)', () => {
  it('masks a readback the provider split across two adjacent segments', () => {
    const r = scrubSegments([
      { id: 's1', speaker: 'caller', text: 'my card is 4242 4242' },
      { id: 's2', speaker: 'caller', text: '4242 4242 got it?' },
      { id: 's3', speaker: 'agent', text: 'please use the link instead' },
    ]);
    expect(r.count).toBeGreaterThan(0);
    const joinedOut = r.segments.map((s) => s.text).join(' ');
    expect(joinedOut).not.toContain('4242 4242');
    expect(joinedOut).toContain('[card ending 4242]');
    expect(r.segments[2].text).toBe('please use the link instead');
  });
  it('leaves clean segment arrays untouched and passes non-arrays through', () => {
    const segs = [{ id: 's1', text: 'hello' }, { id: 's2', text: 'phone 941-555-1234' }];
    expect(scrubSegments(segs)).toEqual({ segments: segs, count: 0 });
    expect(scrubSegments(null)).toEqual({ segments: null, count: 0 });
  });
});

describe('scrubPans — CVV context redaction', () => {
  it('masks the equals form exactly like the colon form (#6375 follow-up)', () => {
    for (const [input, expected] of [
      ['cvv=123', 'cvv=[code removed]'],
      ['CVV = 123', 'CVV = [code removed]'],
      ['CVV2=4321', 'CVV2=[code removed]'],
      ['cvc =987 ok', 'cvc =[code removed] ok'],
      ['card security code=123', 'card security code=[code removed]'],
      ['cvv=one two three', 'cvv=[code removed]'],
    ]) {
      expect(scrubPans(input)).toBe(expected);
      expect(scrubPans(input.replace('=', ':'))).toBe(expected.replace('=', ':'));
    }
    expect(scrubPans('cvv=none')).toBe('cvv=none');
    expect(scrubPans('cv=123')).toBe('cv=123');
  });
  it('masks a numeric CVV named in context', () => {
    expect(scrubPans('the cvv is 123 thanks')).toBe('the cvv is [code removed] thanks');
    expect(scrubPans('card security code 4 5 6 7.')).toBe('card security code [code removed].');
  });
  it('masks a punctuated CVV readback (round-3: providers punctuate pauses)', () => {
    expect(scrubPans('cvv is 1, 2, 3 ok')).toBe('cvv is [code removed] ok');
    expect(scrubPans('the card security code 4. 5. 6 done')).toBe('the card security code [code removed] done');
  });
  it('masks a spoken CVV named in context', () => {
    expect(scrubPans('my cvc is one two three ok')).toBe('my cvc is [code removed] ok');
  });
  it('masks spaced/punctuated CVV acronyms (round-7: providers spell them out)', () => {
    expect(scrubPans('the C V V is 123')).toBe('the C V V is [code removed]');
    expect(scrubPans('C.V.C. is 4 5 6 ok')).toBe('C.V.C. is [code removed] ok');
  });
  it('bare "security code" masks ONLY with card context nearby (round-7/8 P2)', () => {
    // Card wording nearby → it's the card's code.
    expect(scrubPans('reading the card now, security code is 123')).toBe('reading the card now, security code is [code removed]');
    // No context at all → left alone (could be anything).
    expect(scrubPans('security code is 1234')).toBe('security code is 1234');
    // Gate/access wording → an ENTRY code the extraction must keep.
    const gate = 'the gate security code is 1234';
    expect(scrubPans(gate)).toBe(gate);
    const lockbox = 'lock box security code is 321 for the tech';
    expect(scrubPans(lockbox)).toBe(lockbox);
  });
  it('leaves bare 3-4 digit runs without context untouched', () => {
    const s = 'gate code 1234 and unit 567';
    expect(scrubPans(s)).toBe(s);
  });
});

describe('scrubPans — round 7/8 hardening', () => {
  it('absorbs a slash-form expiry + CVV tail into the mask (round-7)', () => {
    expect(scrubPans('4242 4242 4242 4242, 12/28 123')).toBe('[card ending 4242] [code removed]');
  });
  it('masks a readback split one group per segment via the sliding window (round-7/8)', () => {
    const r = scrubSegments([
      { id: 's1', text: '4242' },
      { id: 's2', text: '4242' },
      { id: 's3', text: '4242' },
      { id: 's4', text: '4242' },
      { id: 's5', text: 'thanks' },
    ]);
    expect(r.count).toBe(1);
    expect(r.segments[0].text).toBe('[card ending 4242]');
    expect(r.segments[1].text).toBe('');
    expect(r.segments[2].text).toBe('');
    expect(r.segments[3].text).toBe('');
    expect(r.segments[4]).toEqual({ id: 's5', text: 'thanks' });
  });
  it('masks a SECOND spoken card in the same run instead of returning it verbatim (round-8)', () => {
    const W = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    const say = (digits) => digits.split('').map((d) => W[Number(d)]).join(' ');
    const two = `${say('4242424242424242')} ${say('4012888888881881')}`;
    expect(scrubPansDetailed(two)).toEqual({ text: '[card ending 4242] [card ending 1881]', count: 2 });
  });
  it('masks a spoken 2-series Mastercard + FUTURE expiry that also decomposes as phones (round-7)', () => {
    const W = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    const say = (digits) => digits.split('').map((d) => W[Number(d)]).join(' ');
    const r = scrubPansDetailed(`${say('2222000000200202')} one two two eight`);
    expect(r.count).toBe(1);
    expect(r.text).toBe('[card ending 0202] [code removed]');
  });
  it('a phone pair in the 2-series range with a PAST-dated MMYY tail still survives (round-4 posture kept)', () => {
    // 239 = Fort Myers — a dictated local callback pair must never be eaten.
    const phones = 'two three nine five five five one two three four three zero five two three four zero one two three';
    expect(scrubPans(phones)).toBe(phones);
  });
});

describe('scrubPans — round 9 hardening', () => {
  const W9 = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const say9 = (digits) => digits.split('').map((d) => W9[Number(d)]).join(' ');

  it('a CVV/expiry read into the NEXT diarized segment is absorbed with the PAN (round-9)', () => {
    const r = scrubSegments([{ text: '4242 4242 4242 4242' }, { text: '123' }]);
    expect(r.segments[0].text).toBe('[card ending 4242] [code removed]');
    expect(r.segments[1].text).toBe('');
    expect(r.count).toBe(1);
  });

  it('an unrelated digit segment after a masked line is NOT consumed', () => {
    const r = scrubSegments([{ text: 'cvv is 123' }, { text: 'my address is 456 Oak' }]);
    expect(r.segments[0].text).toBe('cvv is [code removed]');
    expect(r.segments[1].text).toBe('my address is 456 Oak');
  });

  it('comma-spelled CVV acronyms match (round-9)', () => {
    expect(scrubPans('C, V, V is 123')).toBe('C, V, V is [code removed]');
    expect(scrubPans('C, V, C, is 4 5 6')).toBe('C, V, C, is [code removed]');
  });

  it('a current-year but already-expired month is not a live expiry — phones keep winning (round-9)', () => {
    const now = new Date();
    const mm = now.getMonth() + 1;
    const yy = String(now.getFullYear() % 100).padStart(2, '0');
    if (mm > 1) {
      const pastMm = String(mm - 1).padStart(2, '0');
      const phonesWithStaleTail = `${say9('2222000000200202')} ${say9(pastMm)} ${say9(yy)}`;
      expect(scrubPans(phonesWithStaleTail)).toBe(phonesWithStaleTail);
    }
    if (mm < 12) {
      const futureMm = String(mm + 1).padStart(2, '0');
      const cardWithLiveTail = `${say9('2222000000200202')} ${say9(futureMm)} ${say9(yy)}`;
      const r = scrubPansDetailed(cardWithLiveTail);
      expect(r.count).toBe(1);
      expect(r.text).toBe('[card ending 0202] [code removed]');
    }
  });
});

describe('scrubPans — round 10 hardening', () => {
  const W10 = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const say10 = (digits) => digits.split('').map((d) => W10[Number(d)]).join(' ');

  it('splits an unseparated PAN+CVV token whose combination ALSO passes Luhn', () => {
    expect(scrubPansDetailed('4242424242424242006')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
  });

  it('splits an unseparated PAN+CVV token whose combination FAILS Luhn', () => {
    expect(scrubPansDetailed('4242424242424242426')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
  });

  it('masks a spoken readback with a spoken "slash" expiry separator (round-10)', () => {
    const r = scrubPansDetailed(`${say10('4242424242424242')} one two slash two eight one two three`);
    expect(r.count).toBe(1);
    expect(r.text).toBe('[card ending 4242] [code removed]');
  });

  it('matches "number is" CVV phrasing, numeric and spoken (round-10)', () => {
    expect(scrubPans('CVV number is 123')).toBe('CVV number is [code removed]');
    expect(scrubPans('C, V, V number is one two three')).toBe('C, V, V number is [code removed]');
  });

  it('still leaves dictated phone numbers untouched after the split logic', () => {
    const s = 'call me at 9415551234 or 2395551234';
    expect(scrubPans(s)).toBe(s);
  });
});

describe('scrubPans — round 11 hardening', () => {
  it('splits a grouped span whose LAST group merged with the CVV', () => {
    expect(scrubPansDetailed('4242 4242 4242 4242123')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
  });

  it('joins groups across wide whitespace', () => {
    expect(scrubPansDetailed('4242    4242    4242    4242')).toEqual({ text: '[card ending 4242]', count: 1 });
  });

  it('absorbs a digit-by-digit CVV after the expiry (digit budget, not group cap)', () => {
    expect(scrubPansDetailed('4242 4242 4242 4242 12 28 1 2 3')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
  });

  it('grouped phones still survive the span split and wide-whitespace joins', () => {
    const s1 = 'call me at 941 555 1234 or 239 555 9876';
    expect(scrubPans(s1)).toBe(s1);
    const s2 = '9415551234 2395559876';
    expect(scrubPans(s2)).toBe(s2);
  });
});

describe('scrubPans — round 12 hardening', () => {
  it('masks BOTH cards when two PANs are read back-to-back (absorb never eats the second head)', () => {
    expect(scrubPansDetailed('4111 1111 1111 1111 4242 4242 4242 4242'))
      .toEqual({ text: '[card ending 1111] [card ending 4242]', count: 2 });
  });

  it('splits a 13-digit Visa fused with a 4-digit code at 17 total digits (IIN-aware lengths)', () => {
    expect(scrubPansDetailed('42222222222221234')).toEqual({ text: '[card ending 2222] [code removed]', count: 1 });
  });

  it('a 16-digit Luhn-invalid token still never splits (order/reference numbers stay intact)', () => {
    const s = 'ref number 4242424242424241 on file';
    expect(scrubPans(s)).toBe(s);
  });

  it('splits an Amex fused with its 4-digit CVV on the native 15 (last4 never a CVV digit)', () => {
    expect(scrubPansDetailed('3714496353984311234')).toEqual({ text: '[card ending 8431] [code removed]', count: 1 });
  });

  it('card wording AFTER the code satisfies the bare security-code context', () => {
    expect(scrubPans('security code is 123 for the card')).toBe('security code is [code removed] for the card');
    const gate = 'the gate security code is 1234';
    expect(scrubPans(gate)).toBe(gate);
  });

  it('expiry+CVV absorbs still work and phones still survive', () => {
    expect(scrubPansDetailed('4242 4242 4242 4242 12 28 123')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
    const phones = 'call me at 941 555 1234 or 239 555 9876';
    expect(scrubPans(phones)).toBe(phones);
  });
});

describe('scrubPans — round 13 hardening', () => {
  it('masks a second card whose last group fused with its CVV (split-shaped, not full-Luhn)', () => {
    expect(scrubPansDetailed('4111 1111 1111 1111 4242 4242 4242 4242123'))
      .toEqual({ text: '[card ending 1111] [card ending 4242] [code removed]', count: 2 });
  });

  it('splits fused PAN+MMYY and PAN+MMYY+CVV tokens past the old 19 cap', () => {
    expect(scrubPansDetailed('42424242424242421228')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
    expect(scrubPansDetailed('42424242424242421228123')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
  });

  it('scans long double readbacks instead of bailing at 40 digits', () => {
    expect(scrubPansDetailed('4111 1111 1111 1111 12 28 123 4242 4242 4242 4242 12 28 123'))
      .toEqual({ text: '[card ending 1111] [code removed] [card ending 4242] [code removed]', count: 2 });
  });

  it('unseparated phone pairs and reference numbers still survive the widened splits', () => {
    expect(scrubPans('9415551234 2395559876')).toBe('9415551234 2395559876');
    expect(scrubPans('ref number 4242424242424241 on file')).toBe('ref number 4242424242424241 on file');
  });
});

describe('scrubPans — round 15 hardening', () => {
  it('absorbs the full slash-fused expiry tail via the widest valid split', () => {
    expect(scrubPansDetailed('424242424242424212/28123')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
  });

  it('splits a fused 2-series Mastercard readback (strict future expiry)', () => {
    expect(scrubPansDetailed('22230000484000111228123')).toEqual({ text: '[card ending 0011] [code removed]', count: 1 });
  });

  it('the widened splits still leave tracking numbers, reference numbers, and phone pairs intact', () => {
    for (const s of [
      'tracking 42424242424242424242',
      'ref number 4242424242424241 on file',
      '9415551234 2395559876',
    ]) expect(scrubPans(s)).toBe(s);
  });
});

describe('scrubPans — round 16 hardening', () => {
  it('dash-glued runs still scrub (boundary excludes digits only)', () => {
    expect(scrubPansDetailed('card-4242-4242-4242-4242')).toEqual({ text: 'card-[card ending 4242]', count: 1 });
    expect(scrubPansDetailed('4242-4242-4242-4242-exp')).toEqual({ text: '[card ending 4242]-exp', count: 1 });
    const range = 'the range is 2024-2025 for that plan';
    expect(scrubPans(range)).toBe(range);
  });

  it('a fused 2-series Mastercard with an EXPIRED tail still masks (an expired card is still a PAN)', () => {
    expect(scrubPansDetailed('22230000484000110125123')).toEqual({ text: '[card ending 0011] [code removed]', count: 1 });
  });
});

describe('scrubPans — round 17 hardening', () => {
  const W17 = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const say17 = (digits) => digits.split('').map((d) => W17[Number(d)]).join(' ');

  it('hyphen-separated spoken digit words scrub', () => {
    const hyphenated = '4242424242424242'.split('').map((d) => W17[Number(d)]).join('-');
    expect(scrubPansDetailed(hyphenated)).toEqual({ text: '[card ending 4242]', count: 1 });
  });

  it('absorbs MM + four-digit-year expiries plus the CVV', () => {
    expect(scrubPansDetailed('4242 4242 4242 4242 12 2028 123')).toEqual({ text: '[card ending 4242] [code removed]', count: 1 });
  });

  it('spoken JCB with a future expiry beats the phone guard (precise range + strict expiry)', () => {
    const r = scrubPansDetailed(`${say17('3528000000000007')} one two two eight`);
    expect(r.count).toBe(1);
    expect(r.text).toBe('[card ending 0007] [code removed]');
  });

  it('the FP suite holds against the round-17 widenings', () => {
    for (const s of [
      'tracking 42424242424242424242',
      'ref number 4242424242424241 on file',
      '9415551234 2395559876',
      'call me at 941-555-1234 or (941) 555-9876, order 123456789012, tracking 42424242424242424242',
      'the range is 2024-2025 for that plan',
    ]) expect(scrubPans(s)).toBe(s);
  });
});

describe('scrubPans — safety', () => {
  it('passes non-strings and empties through untouched', () => {
    expect(scrubPansDetailed(null)).toEqual({ text: null, count: 0 });
    expect(scrubPansDetailed(undefined)).toEqual({ text: undefined, count: 0 });
    expect(scrubPansDetailed('')).toEqual({ text: '', count: 0 });
  });
});

describe('scrubTranscriptArtifacts (processor wrapper)', () => {
  it('scrubs transcript, contact-pass stream, and diarized segments together', () => {
    const r = scrubTranscriptArtifacts({
      transcription: `Agent: card number?\nCaller: ${VISA16}`,
      contactPassTranscript: `digits heard: 4242 4242 4242 4242`,
      segments: [
        { id: 's1', speaker: 'caller', text: `it's ${VISA16}` },
        { id: 's2', speaker: 'agent', text: 'thank you' },
      ],
    });
    expect(r.transcription).toContain('[card ending 4242]');
    expect(r.transcription).not.toContain(VISA16);
    expect(r.contactPassTranscript).toBe('digits heard: [card ending 4242]');
    expect(r.segments[0].text).toBe("it's [card ending 4242]");
    expect(r.segments[1]).toEqual({ id: 's2', speaker: 'agent', text: 'thank you' });
    expect(r.count).toBe(3);
  });
  it('handles absent artifacts without throwing', () => {
    const r = scrubTranscriptArtifacts({ transcription: 'hello', contactPassTranscript: null, segments: null });
    expect(r).toEqual({ transcription: 'hello', contactPassTranscript: null, segments: null, count: 0 });
    expect(scrubTranscriptArtifacts({}).count).toBe(0);
  });
});

describe('scrubStructuredTranscript (fallback-heal for legacy transcript_structured)', () => {
  it('scrubs segments and the contact-pass stream inside the stored JSON', () => {
    const stored = JSON.stringify({
      provider: 'openai',
      segments: [{ id: 's1', text: `card ${VISA16}` }, { id: 's2', text: 'hello' }],
      contact_pass_transcript: `digits ${VISA16}`,
    });
    const r = scrubStructuredTranscript(stored);
    expect(r.count).toBe(2);
    const parsed = JSON.parse(r.json);
    expect(parsed.segments[0].text).toBe('card [card ending 4242]');
    expect(parsed.segments[1].text).toBe('hello');
    expect(parsed.contact_pass_transcript).toBe('digits [card ending 4242]');
  });
  it('passes null/unparseable/clean blobs through untouched', () => {
    expect(scrubStructuredTranscript(null)).toEqual({ json: null, count: 0 });
    expect(scrubStructuredTranscript('not-json{')).toEqual({ json: 'not-json{', count: 0 });
    const clean = JSON.stringify({ segments: [{ text: 'hi' }] });
    expect(scrubStructuredTranscript(clean)).toEqual({ json: clean, count: 0 });
  });
});

describe('scrubPansTracked — edits in input coordinates (#6375 follow-up)', () => {
  const edits = (text) => {
    const { tracker, count } = scrubPansTracked(createEditTracker(text));
    return { out: tracker.text, count, list: trackedEditList(tracker) };
  };

  it('reports only the card span, the absorbed expiry/CVV included', () => {
    const text = 'before 4111 1111 1111 1111 12 28 123 after';
    const { out, list } = edits(text);
    expect(out).toBe('before [card ending 1111] [code removed] after');
    expect(list).toEqual([{ start: 7, end: 36, text: '[card ending 1111] [code removed]' }]);
    expect(text.slice(0, 7) + list[0].text + text.slice(36)).toBe(out);
  });

  it('reports each card as its own edit and leaves the text between them', () => {
    const text = 'a 4111 1111 1111 1111 b 5555 5555 5555 4444 c';
    expect(edits(text).list).toEqual([
      { start: 2, end: 21, text: '[card ending 1111]' },
      { start: 24, end: 43, text: '[card ending 4444]' },
    ]);
  });

  it('gives a CVV keyword edit only the code', () => {
    const text = 'x cvv=123 y';
    expect(edits(text).list).toEqual([{ start: 6, end: 9, text: '[code removed]' }]);
  });

  it('applying the edits to the input gives the scrubPansDetailed text', () => {
    for (const text of [
      'card 4111 1111 1111 1111 and 5555 5555 5555 4444 12/28 cvv: 123 end',
      'four one one one one one one one one one one one one one one one then cvc is one two three',
      'nothing here, call 941 555 0100',
    ]) {
      const { list } = edits(text);
      let rebuilt = '';
      let cursor = 0;
      for (const edit of list) { rebuilt += text.slice(cursor, edit.start) + edit.text; cursor = edit.end; }
      expect(rebuilt + text.slice(cursor)).toBe(scrubPansDetailed(text).text);
    }
  });
});
