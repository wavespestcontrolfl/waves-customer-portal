import { expect, test } from 'vitest';
import { customerHomeFromNote } from './customer-home-words';

test.each([
  ['Customer was home, I spoke with them.', 'tech_home_spoke_with_them'],
  ['Did the usual. Spoke with Mrs. Jones about the ants.', 'tech_home_spoke_with_them'],
  ['Talked to the homeowner at the door', 'tech_home_spoke_with_them'],
  ["She was home but didn't come to the door", 'tech_home_no_answer'],
  ["Customer home, didn't speak with them", 'tech_home_no_answer'],
  ['Nobody home, gate was open, got everything', 'not_home_full_access'],
  ['Customer not home, full access', 'not_home_full_access'],
  ["Not home, couldn't get in the back yard", 'not_home_partial_access'],
  ['Did the usual, 5 grams of Advion in the kitchen, nobody home, gate was locked', 'not_home_partial_access'],
  ['Nobody home', 'customer_not_home'],
  ["The customer wasn't home.", 'customer_not_home'],
  ['Nobody was home. Gate was locked but I had the code.', 'customer_not_home'],
  ['Customer was home.', 'customer_home'],
  ['Nobody home. I did not have the gate code.', 'customer_not_home'],
  ['Nobody home, did not have full access', 'customer_not_home'],
  ['Nobody home, never got everything done', 'customer_not_home'],
  ['Nobody home, got everything but the back yard', 'not_home_partial_access'],
  ['Nobody home, no access issues, gate was open', 'not_home_full_access'],
  ["Nobody home, gate wasn't open", 'customer_not_home'],
])('"%s" is %s', (note, value) => { expect(customerHomeFromNote(note)).toBe(value); });

test.each([
  '', 'Did the usual outside of the home.', 'Sprayed around the home by linear feet.', 'Gate was locked.', 'No answer at the door.',
  'Spoke with the neighbor.', 'Spoke with her on the phone.', 'Nobody was home last time.', 'Customer will be home tomorrow.',
  'Text him if they are not home.', 'The shed was home to a wasp nest.', 'Not sure if the customer was home.', 'I think she was home.', 'Nobody home at first, then I spoke with her outside.',
])('"%s" does not say', (note) => { expect(customerHomeFromNote(note)).toBe(''); });
