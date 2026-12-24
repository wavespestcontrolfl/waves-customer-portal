import { expect, test } from 'vitest';
import { serviceHeadline } from './ReportViewPage';

test.each([
  ['Quarterly Pest Control Service', 'your Quarterly Pest Control service is complete!'],
  ['Quarterly Pest Control Service and Quarterly Rodent Bait Station Service', 'your Quarterly Pest Control and Quarterly Rodent Bait Station services are complete!'],
  ['lawn care', 'your lawn care service is complete!'],
  ['', 'your service is complete!'],
])('the report headline names what was done: %s', (label, headline) => {
  expect(serviceHeadline('your service is complete!', label)).toBe(headline);
});
