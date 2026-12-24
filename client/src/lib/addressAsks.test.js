import { expect, it } from 'vitest';
import { addressAskQuery } from './addressAsks';

it('asks about a saved home, or the address typed on the screen', () => {
  expect(addressAskQuery({ customerId: 'c1', propertyId: 'p1' }))
    .toBe('address_confirmation=true&status=active&customer_id=c1&property_id=p1');
  expect(addressAskQuery({ customerId: 'c1', propertyId: '' })).not.toContain('property_id');
  expect(new URLSearchParams(addressAskQuery({ customerId: 'c1', serviceAddress: '5 Oak St #4, Venice' })).get('service_address'))
    .toBe('5 Oak St #4, Venice');
  // A blank estimate address is still an answer: nothing is filled in yet.
  expect(addressAskQuery({ customerId: 'c1', serviceAddress: '' })).toContain('service_address=');
});
