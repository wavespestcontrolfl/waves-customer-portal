const { PDFDocument } = require('pdf-lib');
const { nameParts, addressParts, idCardApplicationValues, buildIdCardApplicationPdf } = require('../services/pdf/id-card-application-pdf');

const TECH = {
  name: 'Sam', applicator_printed_name: 'Samuel Lee Fixture Jr.', role: 'technician', dob: '1998-03-09',
  email: 'sam@example.invalid', google_email: 'sam.work@example.invalid', phone: '(555) 555-0100',
  address: '100 Example Way, Bradenton, FL 34205, USA',
};

test('a legal name goes in the four name boxes', () => {
  expect(nameParts('Samuel Lee Fixture Jr.')).toEqual({ first: 'Samuel', middle: 'Lee', last: 'Fixture', suffix: 'Jr.' });
  expect(nameParts('Sam Fixture')).toEqual({ first: 'Sam', middle: '', last: 'Fixture', suffix: '' });
  expect(nameParts('Sam')).toEqual({ first: 'Sam', middle: '', last: '', suffix: '' });
});

test('an address is split only when it is complete; anything else prints whole', () => {
  expect(addressParts('100 Example Way, Unit 4, Bradenton, FL 34205')).toEqual({ street: '100 Example Way, Unit 4', city: 'Bradenton', state: 'FL', zip: '34205' });
  expect(addressParts('100 Example Way')).toEqual({ street: '100 Example Way', city: '', state: '', zip: '' });
  expect(addressParts(null)).toEqual({ street: '', city: '', state: '', zip: '' });
});

test('the legal name wins over the display name, and the employer is Waves', () => {
  expect(idCardApplicationValues(TECH)).toMatchObject({
    first: 'Samuel', last: 'Fixture', printName: 'Samuel Lee Fixture Jr.', birthMonth: '03', birthDay: '09', birthYear: '1998',
    technician: 'X', employer: 'Waves Pest Control, LLC', workCity: 'Bradenton', workState: 'FL', workZip: '34211',
  });
  expect(idCardApplicationValues({ ...TECH, applicator_printed_name: null })).toMatchObject({ first: 'Sam', printName: 'Sam' });
  expect(idCardApplicationValues({ ...TECH, role: 'admin' }).technician).toBe('');
});

test('fills the five-page state form, with accents, and with nothing on file', async () => {
  for (const tech of [TECH, { ...TECH, applicator_printed_name: 'José Núñez 😀' }, { name: 'Sam', role: 'technician' }]) {
    const bytes = await buildIdCardApplicationPdf(tech);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(5);
  }
});
