import { expect, it } from 'vitest';
import { formatPhone } from './formatPhone';

it.each([
  ['9415550100', '(941) 555-0100'],
  ['+19415550100', '(941) 555-0100'],
  ['1 (941) 555-0100', '(941) 555-0100'],
  ['+44 20 7946 0958', '+44 20 7946 0958'],
  ['+65 6123 4567', '+65 6123 4567'],
  ['555-0100', '555-0100'],
  [null, ''],
])('formats %s as %s', (raw, shown) => expect(formatPhone(raw)).toBe(shown));
