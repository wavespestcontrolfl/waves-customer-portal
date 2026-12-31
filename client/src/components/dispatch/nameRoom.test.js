import { expect, it } from 'vitest';
import { nameGoesOver } from './nameRoom';

const ANN = { at: { lat: 27.45, lng: -82.4 }, name: 'Ann' };
const words = (lat, more) => ({ at: { lat, lng: -82.42 }, text: '12:00 Sample A.', left: false, ...more });

it('a name stands over the photo only when the words of a stop are under it', () => {
  // At this zoom 0.01 degrees are about 16 pixels.
  expect(nameGoesOver(ANN, [words(27.43)], 11)).toBe(true);
  expect(nameGoesOver(ANN, [words(27.43, { left: true })], 11)).toBe(false);
  expect(nameGoesOver(ANN, [words(27.47)], 11)).toBe(false);
  expect(nameGoesOver(ANN, [words(27.43), words(27.47)], 11)).toBe(false);
  // Closer in there is room.
  expect(nameGoesOver(ANN, [words(27.43)], 14)).toBe(false);
});
