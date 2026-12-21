const { customerMessagesFrom } = require('../services/customer-messages');

const text = (words, day = '2026-12-19') => ({ source: 'Text', day, text: words });
const pestsOf = (words) => (customerMessagesFrom([text(words)])?.reported || []).map(({ pest, place }) => [pest, place]);

describe('customerMessagesFrom', () => {
  test('a call becomes one line per pest with its place; other texts are listed with their words', () => {
    expect(customerMessagesFrom([
      text("Do you know what time you'll be here, I have errands to run", '2026-12-21'),
      { source: 'Call', day: '2026-12-08', text: 'Customer reported ants (yard); german cockroaches (kitchen).' },
    ])).toEqual({
      reported: [
        { pest: 'Ants', place: 'Yard', source: 'Call', day: '2026-12-08' },
        { pest: 'German cockroaches', place: 'Kitchen', source: 'Call', day: '2026-12-08' },
      ],
      messages: [{ source: 'Text', day: '2026-12-21', text: "Do you know what time you'll be here, I have errands to run" }],
    });
  });

  test('a pest and its place are read from a plain statement, and the text itself is still listed', () => {
    const out = customerMessagesFrom([text('Seeing ghost ants by the kitchen pantry.')]);
    expect(out.reported).toEqual([{ pest: 'Ghost ants', place: 'Kitchen pantry', source: 'Text', day: '2026-12-19' }]);
    expect(out.messages).toHaveLength(1);
  });

  test.each([
    'No more ants, thank you!',
    "I haven't seen any roaches since you came.",
    'The ants in the kitchen are gone.',
    'Do you treat for termites?',
    'Time flies! See you Monday.',
    'The dog is in the back yard.',
  ])('reports no pest from %j, but lists it', (words) => {
    const out = customerMessagesFrom([text(words)]);
    expect(out.reported).toEqual([]);
    expect(out.messages.map((message) => message.text)).toEqual([words]);
  });

  test('two pests in one sentence: neither is given a place', () => {
    expect(pestsOf('Ants in the garage and spiders on the lanai')).toEqual([['Ants', ''], ['Spiders', '']]);
  });

  test('a repeated pest shows once, and a bare one gives way to one with a place', () => {
    const { reported } = customerMessagesFrom([
      text('Ants again!'), text('Ants in the kitchen.'), { source: 'Call', day: '2026-12-08', text: 'Customer reported ants (kitchen).' },
    ]);
    expect(reported).toEqual([{ pest: 'Ants', place: 'Kitchen', source: 'Text', day: '2026-12-19' }]);
  });

  test('a call line it cannot read stays a message; nothing at all answers null', () => {
    expect(customerMessagesFrom([{ source: 'Call', day: '2026-12-08', text: 'Customer reported ants; spi…' }]).messages).toHaveLength(1);
    expect(customerMessagesFrom([])).toBeNull();
  });
});
