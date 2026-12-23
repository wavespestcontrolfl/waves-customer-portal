// The starter pictures: a catalog name gets its own product's picture or none, never another formulation's.
const fs = require('fs');
const path = require('path');
const { productThumb } = require('../services/product-thumbs');

const DIR = path.join(__dirname, '..', 'assets', 'product-thumbs');
const link = (id) => `data:image/webp;base64,${fs.readFileSync(path.join(DIR, `${id}.webp`)).toString('base64')}`;

test.each([
  ['Headway Fungicide', 'headway'], ['Headway G', 'headway-g'], ['Dismiss 64 oz', 'dismiss'], ['Dismiss NXT', 'dismiss-nxt'],
  ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', 'sedgehammer'],
  ['Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide', 'sedgehammer-plus'],
  ['Suspend PolyZone', 'suspend-polyzone'], ['Summit Mosquito Dunk Tablets', 'mosquito-dunks'], ['Bifen I/T', 'bifen-it'],
  ['Kontos Insecticide/Miticide', 'kontos'], ['In2Care Mosquito Station', 'in2care'],
  ['Dylox 6.2 G Granular Insecticide', 'dylox-6-2'], ['Taurus SC', 'taurus-sc'], ['Quali-Pro Strobe Pro SC', 'strobe-pro-sc'],
])('%s shows %s', (name, id) => { expect(productThumb(name)).toBe(link(id)); });

test.each(['Acelepryn G', 'Dismiss South', 'LESCO Dimension 0.21% 18-0-10', 'Atticus Talak', 'Termidor HE', '', null])('%s has no picture', (name) => {
  expect(productThumb(name)).toBeNull();
});

test('every picture is small', () => {
  for (const file of fs.readdirSync(DIR)) expect(fs.statSync(path.join(DIR, file)).size).toBeLessThan(8000);
});
