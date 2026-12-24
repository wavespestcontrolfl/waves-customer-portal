'use strict';

// Who is moving in: the caller, or a renter of theirs? (call-move-in-veto.js) Fictional speech only.
const { buyerOrMoveInVeto } = require('../services/call-move-in-veto');

const veto = (transcript, extra = {}) => buyerOrMoveInVeto({ transcript, callSummary: 'Caller has a new tenant moving in.', callerRole: 'owner', ...extra });

describe('a renter of the caller is the one moving in: no veto', () => {
  test.each([
    'Caller: I need it done before my tenant moving in Friday.',
    'Caller: I have a new tenant who is gonna be moving in this weekend.',
    'Caller: My renters just moved in and they saw roaches.',
    'Caller: It is for the tenants, they\'re moving in on the first.',
    'Caller: It is for the tenants, they’re moving in on the first.',
    'Caller: I have a new tenant\nmoving in on Friday.',
    'Agent: Is somebody living there?\nCaller: No, a tenant is moving in.\nAgent: Okay, when is the tenant moving in?',
  ])('%s', (said) => { expect(veto(said)).toBe(false); });
});

describe('the caller, somebody else, or nobody clear: the veto stays', () => {
  test.each([
    ['the caller', 'Caller: We are moving in on Friday.'],
    ['the caller just did', 'Caller: Hi, I just moved in.'],
    ['the caller is the renter', 'Caller: I\'m the tenant moving in.'],
    ['the caller is the renter, with a stumble', 'Caller: I\'m, uh, the new tenant moving in on Friday.'],
    ['the caller and a renter', 'Caller: My tenant and I are moving in.'],
    ['the caller, told to a renter', 'Caller: I told the tenant I\'m moving in.'],
    ['a renter and also the caller', 'Caller: A tenant is moving in upstairs.\nCaller: I just moved in downstairs.'],
    ['the caller is the renter, with a word of ours in between', 'Caller: I am the\nAgent: Uh huh\nCaller: tenant moving in tomorrow.'],
    ['a renter, and the caller with a word of ours in between', 'Caller: My tenant is moving in upstairs. I just moved\nAgent: Uh huh\nCaller: in downstairs.'],
    ['the caller is the renter, over two lines', 'Caller: I am the\nCaller: tenant moving in tomorrow.'],
    ['a relative', 'Caller: My daughter is moving in.'],
    ['only the agent says renter', 'Agent: So a tenant is moving in?\nCaller: Right.'],
    ['the agent asks the caller', 'Caller: A tenant is moving in.\nAgent: When are you moving in?'],
    ['the caller, in a turn after one about the tenant', 'Caller: I spoke to the tenant\nAgent: Okay, and what is going on?\nCaller: Just moved in yesterday.'],
    ['no speaker labels', 'A tenant is moving in.'],
    ['only the summary says it', 'Caller: Please come out.'],
  ])('%s', (_who, said) => { expect(veto(said)).toBe(true); });

  test('a role the extraction calls tenant or home_buyer is never lifted', () => {
    const said = 'Caller: A tenant is moving in.';
    expect(veto(said, { callerRole: 'tenant' })).toBe(true);
    expect(veto(said, { callerRole: 'home_buyer' })).toBe(true);
  });

  test.each(['I just bought the place', 'We are closing on it', 'I\'m the new owner', 'The previous owner used you'])('a sale always vetoes, renter or not: %s', (sale) => {
    expect(veto(`Caller: ${sale}. A tenant is moving in.`)).toBe(true);
    expect(veto('Caller: A tenant is moving in.', { callSummary: `${sale}.` })).toBe(true);
  });
});

test('a call that says none of it is not vetoed', () => {
  expect(buyerOrMoveInVeto({ transcript: 'Caller: I see ants.', callSummary: 'Ants in the kitchen.' })).toBe(false);
});
