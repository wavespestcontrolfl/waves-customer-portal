/** Finding the second listen's version of a misheard address, and when Google is asked about it. Made-up places. */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { secondListenStreet, practiceSecondListen, practiceSecondListenOnCall } = require('../services/address-validation/second-listen');

describe('the second listen\'s version of the street', () => {
  test.each([
    ['26 Twin Pelican Bay Lane', 'My address is 2610 Pelican Bay Lane, 1D.', { street: '2610 Pelican Bay Lane' }],
    ['43315 Heron Court', 'this is Pat, 4315 Heron Court.', { street: '4315 Heron Court' }],
    ['566 38 Walnut Ave', 'I live at 5638 Walnut Avenue, Sarasota', { street: '5638 Walnut Avenue' }],
    ['9801 280th Street East', 'address 9801 289th Street East, Myakka City', { street: '9801 289th Street East' }],
    ['7114 58 Or 50a Terrace East', '7114 58 Terrace, T-E-R-R-A-C-E. East.', { street: '7114 58 Terrace East' }],
    ['17 Cob Field Trail', '17 Cobb, C-O-B-B, Trail in Parrish', { street: '17 Cobb Trail' }],
    ['17 Oak Street', 'It is 17 Oak Street. Yes, 17 Oak St.', { reason: 'heard_the_same' }],
    // A neighbor's number on the same street is another house, not a mishearing.
    ['2610 Pelican Bay Lane', 'next door is 2614 Pelican Bay Lane', { reason: 'not_in_second_listen' }],
    // The number lost digits, but it is another street.
    ['26 Heron Court', '2610 Pelican Bay Lane', { reason: 'not_in_second_listen' }],
    ['26 Twin Pelican Bay Lane', '2610 Pelican Bay Lane, no, 2601 Pelican Bay Lane', { reason: 'more_than_one_version' }],
    ['14360 East State Road 64', '14360 East State Road 64 in Bradenton', { reason: 'not_in_second_listen' }],
    ['Pelican Bay Lane', '2610 Pelican Bay Lane', { reason: 'no_house_number' }],
    ['26 Oak Lane', null, { reason: 'not_in_second_listen' }],
  ])('%s, second listen "%s"', (heardStreet, text, expected) => {
    expect(secondListenStreet({ text, heardStreet })).toEqual(expected);
  });
});

describe('asking Google', () => {
  const ask = (over = {}) => {
    const validate = jest.fn(async () => ({ status: 'validated_accept', normalized: { street_line_1: '2610 Pelican Bay Ln' } }));
    const input = {
      verdict: { status: 'missing_component' }, secondTranscript: 'It is 2610 Pelican Bay Lane, 1D.',
      serviceAddress: { street_line_1: '26 Twin Pelican Bay Lane', street_line_2: '1D', city: 'Sarasota', postal_code: '34237', raw_text: '26 Twin Pelican Bay Lane, 1D' },
      findKnownCaller: async () => null, outOfServiceFlagged: false, validate, ...over,
    };
    return practiceSecondListen(input).then((answer) => ({ answer, validate: input.validate }));
  };

  test('asks once about the second version, with the unit, city and ZIP from the call', async () => {
    const { answer, validate } = await ask();
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0][0].addressLines).toEqual(['2610 Pelican Bay Lane 1D', 'Sarasota 34237']);
    expect(answer).toMatchObject({ outcome: 'would_use', street: '2610 Pelican Bay Lane' });
  });

  test('a version Google is not sure about is never one it would use', async () => {
    const { answer } = await ask({ validate: jest.fn(async () => ({ status: 'confirm_needed' })) });
    expect(answer.outcome).toBe('google_not_sure');
  });

  test('a state the caller named goes with the new street', async () => {
    const { validate } = await ask({ serviceAddress: { street_line_1: '26 Twin Pelican Bay Lane', city: 'Atlanta', raw_text: '26 Twin Pelican Bay Lane, Atlanta, GA 30301' } });
    expect(validate.mock.calls[0][0].addressLines[1]).toBe('Atlanta GA');
  });

  test.each([
    ['Google confirmed the first address', { verdict: { status: 'validated_accept' } }],
    ['the address is outside the area', { verdict: { status: 'out_of_service_area' } }],
    ['only the unit is missing', { verdict: { status: 'ambiguous', granularity: 'PREMISE', missingComponents: ['subpremise'] } }],
    ['there was no second listen', { secondTranscript: null }],
    ['the call had no address', { verdict: null, serviceAddress: null }],
  ])('asks nothing when %s', async (_name, over) => {
    const { answer, validate } = await ask(over);
    expect(answer).toBeNull();
    expect(validate).not.toHaveBeenCalled();
  });
});

describe('the switch', () => {
  afterEach(() => { delete process.env.GATE_CALL_SECOND_LISTEN_ADDRESS; });
  const input = (findKnownCaller) => ({ conn: jest.fn(), call: { id: 'c' }, procToken: 't', verdict: { status: 'missing_component' }, serviceAddress: { street_line_1: '26 Twin Oak Lane' }, secondTranscript: '2610 Oak Lane', findKnownCaller });

  test.each([undefined, 'off', 'true', 'live'])('%s looks at nothing and writes nothing', async (value) => {
    if (value) process.env.GATE_CALL_SECOND_LISTEN_ADDRESS = value;
    const args = input(jest.fn());
    await practiceSecondListenOnCall(args);
    expect(args.findKnownCaller).not.toHaveBeenCalled();
    expect(args.conn).not.toHaveBeenCalled();
  });

  test('a failure inside never reaches the call', async () => {
    process.env.GATE_CALL_SECOND_LISTEN_ADDRESS = 'shadow';
    const args = input(jest.fn(async () => { throw new Error('down'); }));
    await expect(practiceSecondListenOnCall(args)).resolves.toBeUndefined();
    expect(args.findKnownCaller).toHaveBeenCalled();
  });
});
