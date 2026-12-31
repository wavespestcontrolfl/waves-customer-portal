const { detectSmsOptCommand } = require('../services/messaging/opt-out-detector');

describe('SMS opt-out detector', () => {
  test.each([
    ['STOP', 'opt_out', 'opt_out_keyword'],
    ['stopp', 'opt_out', 'opt_out_natural_language'],
    ['please remove me from this list', 'opt_out', 'opt_out_natural_language'],
    ['remove me', 'opt_out', 'opt_out_natural_language'],
    ['please remove me', 'opt_out', 'opt_out_natural_language'],
    ['take me off', 'opt_out', 'opt_out_natural_language'],
    ["don't text me anymore", 'opt_out', 'opt_out_natural_language'],
    ['wrong number', 'opt_out', 'wrong_number'],
    ['Disliked "STOP"', 'opt_out', 'opt_out_keyword'],
    ['START', 'opt_in', 'opt_in_keyword'],
    ['Opt in', 'opt_in', 'opt_in_keyword'],
  ])('classifies %s', (body, action, reason) => {
    expect(detectSmsOptCommand(body)).toMatchObject({ action, reason });
  });

  test('ignores normal replies', () => {
    expect(detectSmsOptCommand('Can we schedule for Tuesday?')).toEqual({ action: null });
    expect(detectSmsOptCommand('I need to cancel my service')).toEqual({ action: null });
    expect(detectSmsOptCommand("please remove me from Friday's schedule")).toEqual({ action: null });
    expect(detectSmsOptCommand('take me off the route tomorrow')).toEqual({ action: null });
  });

  // Footer-stripping (the `ignoreReplyInstructions` option and its regexes)
  // was removed 2026-09-11 (codex round 3 design fix): this detector now
  // only ever runs against a sender the webhook has already resolved as
  // compliance-eligible, on their full untouched text, so a vendor's own
  // reply-instruction footer is never a scenario this detector needs to
  // defend against — see the comment above `detectSmsOptCommand` and
  // docs/public-route-contracts.md:200-260. It still matches this phrasing
  // as natural-language opt-out (unchanged): who gets that treated as a
  // real opt-out is now decided entirely by the caller's eligibility check.
  test.each([
    'Reply "NO" if you need me to stop texting',
    'Reply STOP to stop messages',
    'Text “STOP” to stop texting you',
    'Say NO if you want us to stop messaging you',
    'We have exclusive leads. Reply STOP to stop messages.',
    'We have exclusive leads\nReply STOP to stop messages',
  ])('still recognizes a reply-instruction footer as natural-language opt-out (no stripping option exists anymore): %s', (body) => {
    expect(detectSmsOptCommand(body).action).toBe('opt_out');
  });

  // A bare "no text(s)" stays a stop request unless the sentence reports, in the past tense, a text
  // that never came; that complaint wording unsubscribed a customer on 2026-10-19. A request is
  // never in the past tense, and questions get no exception. "No more texts" is a request anywhere.
  test.each([
    'No texts please',
    'NO TEXTS!',
    'no sms',
    'No texts, thank you',
    'Ok. No messages.',
    'Please no texts from now on',
    'No text messages please',
    'Hi Adam\nNo texts please',
    'Please no texts or calls',
    'No text messages to me please',
    'No texts please \u{1F64F}',
    'Call me anytime but no texts',
    'I get too many notifications so no texts',
    'I want to receive no texts from you',
    'My answer was no texts',
    'Can I get no texts from you?',
    "I'm traveling Friday so no texts that day",
    'No messages from you',
    'No texts please?',
    'Can I have no texts please?',
    'Please, no texts?',
    'No texts, only calls?',
    'No texts, understood?',
    'I said no texts yesterday',
    'I asked for no texts last week',
    'I would prefer it if I received no texts',
    "I'd rather I got no texts",
    'I wish I got no texts',
    'My preference has been no texts',
    'I had said no texts that day',
    'I asked that no messages were sent to me',
    'I got no text. STOP',
    'There was no message; unsubscribe',
    'I got no text that day.\nStop',
    'I got no text, STOP',
    'I got no text. STOP please',
    'I got no text. Please stop',
    'I got no text. Stop contacting me.',
    'I got no text, stop sending them',
    'I got no text. Unsubscribe me',
    'I got no text. Cancel please',
    'I got your confirmation, but I want no texts that day',
    'I got your message but I need no texts that day',
    'I received your confirmation but I said no texts that day',
    'No\ntexts please',
    'No\nmessages',
    'I got no texts, keep it that way',
    'I got no texts. Please keep it that way.',
    'No texts delivered to this number please',
    'Please no messages delivered to my phone anymore',
    'I got no texts. Stop interrupting me.',
    'I got no texts. Stop instantly.',
    'There were no messages this week and I want it that way',
    'I got the confirmation but no text that day or ever again',
    'I got the confirmation but no text that day or from now on',
    'I have had no texts and I want none anymore',
    'no more texts',
    'Please, no more messages.',
    'No more text messages',
    'We went with another company, no more texts please',
  ])('"no texts" as a request is opt_out: %s', (body) => {
    expect(detectSmsOptCommand(body)).toMatchObject({ action: 'opt_out', reason: 'opt_out_natural_language' });
  });

  test.each([
    'Hi, we had a lawn visit set for Thursday. I got the confirmation two days before but no text that day.',
    'I got the confirmation but no text that day',
    'Why was there no text?',
    'Did you send it? I got no text',
    'I got no text reminder this time',
    'There was no message from the tech',
    'We have had no texts since Monday',
    'No text came',
    'No text messages arrived',
    "There's been no text all week",
    'I got no text that day. Please call me.',
    'I got no text that day, can the tech stop by tomorrow',
    'I got no text that day, please call me',
    "I got no text; don't stop sending reminders",
    'I got no text. Never stop sending me reminders',
    'No text was received',
    'No messages were delivered',
    'No message was sent yesterday',
    'I got no text. Cancel it please',
    'There was no message. End it now',
    'I got no text that day and from now on please text me the day before',
    'I got no text that day, from now on please text me the day before',
    'I got no text again this week',
    'I got no text that day and I do not trust the reminders anymore',
  ])('"no text" that reports a missing text in the past tense is not opt_out: %s', (body) => {
    expect(detectSmsOptCommand(body)).toEqual({ action: null });
  });

  test.each([
    'wrong number',
    'sorry wrong number',
    'you have the wrong number',
    'nobody by that name here',
    'There is no one here by that name',
    'No one with that name lives here',
    'Sorry, you have the wrong number.',
    'You have the wrong person',
    'You called the wrong number',
    'You just texted the wrong number',
    'You guys accidentally dialed the wrong number',
    "You've got the wrong number",
    'Stop texting',
    'Stop texting me',
    'Please stop texting to this number',
    'Do not text this number',
    'Do not contact us',
    'Do not contact via SMS',
    "Don't text me",
    "Don't text me or my wife",
    'Unsubscribe me',
  ])('a genuine opt-out or wrong-number reply still triggers opt_out: %s', (body) => {
    expect(detectSmsOptCommand(body).action).toBe('opt_out');
  });

  test.each([
    'You have the wrong date on my invoice',
    'You have the wrong email for me. Use name@example.com',
    'Sorry called wrong number.',
    'Nobody was home when the tech came by',
    'Sorry, I called the wrong number',
    'I dialed the wrong number',
    'The tech called the wrong number, please call my cell instead',
    'I gave you the wrong number',
    "Don't text my wife about the bill, text me",
    "Don't text to my wife about the bill",
    "Don't text or call my wife",
    'Can you stop texting my husband and text me instead?',
    'Please stop me if I am wrong but is the visit tomorrow?',
    'Do not message the gate guard, just come in',
    "Don't text her, text me on this number",
  ])('ordinary sentences and third-party/caller wrong-number notes are not opt_out: %s', (body) => {
    expect(detectSmsOptCommand(body)).toEqual({ action: null });
  });

  // Owner 2026-12-30: "Yes, treat plain refusals like STOP".
  test.each([
    "I don't want these texts",
    'I dont want these texts',
    'I don\u2019t want any more text messages from you',
    'I do not want to receive texts',
    "I don't want to be contacted",
    "I don't want you texting me",
    "Don't send me any more texts",
    'Stop sending me these messages',
    'Please opt me out',
    'I want to opt out of these texts',
    'Leave me alone',
    'Lose my number',
    'Stop bothering me',
    'Please remove my number from your system',
    'Remove me from your database',
    'I don\u2019t want these texts \u{1F621}',
    "I don't want any more text messages from you",
    'I do not want to receive these messages. Thanks!',
    'Hello, stop these messages',
    "Hi\nI don't want these texts\nThank you",
  ])('a plain refusal is opt_out: %s', (body) => {
    expect(detectSmsOptCommand(body)).toMatchObject({ action: 'opt_out', reason: 'opt_out_natural_language' });
  });

  test.each([
    "I don't want to miss these texts",
    "I don't want texts at night",
    "I don't want texts before 8am",
    "I don't want texts from you on Sundays",
    "I don't want messages going to my husband",
    "Don't send texts to my wife",
    "Don't send me messages about Friday's visit",
    "My tenant said you don't send texts",
    "You don't send me texts anymore",
    'Why did you stop sending me texts?',
    "Please don't stop sending me texts",
    "If you don't want to get messages like this let me know",
    "I'm not saying I don't want texts",
    "I don't want these texts on my work line, please text me on this one",
    "I don't want the mosquito service",
    "If the appointment is canceled, don't send me messages",
    "At night, I don't want these texts",
    "I don't want promotional texts",
    "I don't want messages about this promotion",
    "I don't want texts from your marketing department",
    "I don't want texts from your number at my office",
    "I don't want this kind of text messages",
    "I don't want these texts, the promo ones",
    "I don't want these texts, I mean the review requests",
    "I don't want texts right now",
    "Please stop sending me texts, I'm driving",
    "I don't want texts for a while",
    "I don't want these texts. The review ones",
    "Please stop sending me texts. I'm driving",
    "I don't want texts because I can't read them on this phone, email me",
    "I don't want to be contacted by phone",
    "I don't want texts about your technician being late",
    'Opt me out of texts about my invoice',
    'Remove my number from your system and add my husband',
    "I don't want texts about promotions",
    "Don't send me texts about the lawn",
    "I don't want texts about your arrival time",
    "When I'm at work, please stop sending me texts",
    "I don't want these texts, only on weekends",
    "I don't want these texts. Only for appointments",
    "On Sundays I don't want texts",
    "I don't want you to delete my number",
    "I never asked you to delete my number",
    "Please don't cancel my plan, delete my number or anything else",
    "I don't want you to cancel and remove my information from your system",
    "I don't think you should remove me from your database",
    'Did you delete my number?',
    "My neighbor said I don't want these texts",
    "My wife said, I don't want these texts",
    "My wife said: I don't want these texts",
    "My wife wrote this.\nI don't want these texts",
    "Eli says stop sending me these messages",
    "I don't want these texts, my tenant says",
    "I don't want these texts, the ones from your tech",
    "According to the gate guard, don't send messages",
    "For my mother, please opt me out",
    "I don't want these texts. Night time only",
    "I don't want messages\nabout this promotion",
    "If the appointment is canceled\ndon't send me messages",
    "I don't want these texts. If you text again I will report you",
    "I don't want these texts. About my bill",
    "When I am at the office. Don't send me messages",
    "I don't want these texts. I mean the coupons",
    "I don't want these texts. I love the reminders",
    "Stop sending me messages. I'm in class",
    "Delete my number. You can use 555-0100",
    "I manage this for my mother. I don't want these texts",
    "I don't want these texts. Kidding",
    'Can you get my number from your system?',
    'I want you to get my number from your records',
    "I don't send texts",
    "Sorry I don't send text messages",
    'I never send messages',
    "I don't want texts, right now",
    "I don't want texts...right now",
    "I don't want these texts - now",
    'Please stop the texts and call',
    'Stop sending me messages and call asap',
    "I don't want spam",
    'Not interested in solicitations, thanks',
    'Can you delete this number?',
    'How do I delete my number?',
    'I forget my number',
    "I don't want these texts. I meant the coupons",
    'Stop sending me texts. I changed my mind',
    'Stop the texts. I prefer the daily msgs',
    'Please stop the texts. We head north til November',
    'Opt out of texts? No thanks',
    'Can you stop sending me texts? No',
    "I don't want texts about your service",
    "The gate guard says don't send messages",
    'Liked "Don\'t send messages to this line. Call the office."',
    "I don't want to be home for the spraying",
    'Please opt me out of autopay',
    'Remove my card information from your system',
    'Please remove my wasp nest from the roof',
    'Delete my number and use 555-0100',
    'Please delete my number. My new number is 555-0100',
    'Please leave my gate alone',
    'Loved "Your visit is set for 9 AM. Reply STOP to opt out."',
    'Liked "Reply STOP to opt out of texts"',
    // Real refusals the short list does not know. A person handles them.
    'We do not wish to receive these messages',
    'I no longer want your texts, thanks',
    "I told you I don't want these texts",
    "Please don't send me messages about pest control",
    'I asked you to stop sending me texts',
    'Can you stop sending me texts?',
    'Enough. Stop with the messages',
    'Not interested in receiving texts',
    'Delete my number please',
    'Official notification to cancel all services and remove my information from your database',
    "I don't want texts or calls",
    "I don't live there anymore, please remove my number from your system",
    "We sold the house and don't want these texts",
    "My husband and I don't want these texts",
    "Please don't send me messages about pest control. OK you need to speak with Eli. I don't live in Sarasota anymore.",
    "Hi Adam\nI don't want these texts\nThank you",
    'How do I opt out of these texts?',
    'I am not a customer - stop sending me these messages',
    'Quit sending me messages right now',
    'We moved, so please remove us from your list',
    'Hi Adam, thanks, but please stop these messages',
    "I don't want texts from your company anymore, thanks",
    'Stop these texts to my cell phone please',
  ])('words that are not a refusal of all our texts stay with the office: %s', (body) => {
    expect(detectSmsOptCommand(body)).toEqual({ action: null });
  });

  test('a long hostile text is read quickly', () => {
    const started = Date.now();
    for (const filler of ['i just ', 'i told you guys ', 'please and so ', 'any more of these ', "don't want to get any more ", 'cancel all my plan ', 'thank you guys please ']) {
      detectSmsOptCommand(`${filler.repeat(300)}don't want texts zebra`);
      detectSmsOptCommand(`I don't want texts ${filler.repeat(300)}zebra`);
    }
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
