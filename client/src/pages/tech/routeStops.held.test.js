import { expect, test } from 'vitest';
import { currentStopOf, groupServicesIntoStops } from './routeStops';

const day = (held) => groupServicesIntoStops([
  { id: 'a', customerName: 'Dana Pruitt', status: 'on_site', activeStagedHold: held ? { id: 's', status: held } : null },
  { id: 'b', customerName: 'Lee Grant', status: 'confirmed' },
]);

test.each([['pending', 'b'], ['committing', 'b'], ['failed', 'a'], [null, 'a']])('a closeout that is %s makes %s the current stop', (status, id) => {
  expect(currentStopOf(day(status)).primary.id).toBe(id);
});
