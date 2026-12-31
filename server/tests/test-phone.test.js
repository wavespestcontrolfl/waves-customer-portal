const fs = require('fs');
const path = require('path');
const { testPhone } = require('./helpers/test-phone');

// "+1941555" and random digits, or digits of the clock. Two suites on one database met on the same number by chance.
const CHANCE_PHONE = /`(?:\+1)?[2-9]\d{2,5}\$\{[^`]*(?:random|Date\.now|hrtime)[^`]*\}`/;
const scripts = (dir) => fs.readdirSync(path.join(__dirname, dir)).filter((name) => name.endsWith('.js')).map((name) => path.join(dir, name));

test('testPhone never gives one number twice, and never one a real person could have', () => {
  const phones = Array.from({ length: 20000 }, testPhone);
  expect(new Set(phones).size).toBe(phones.length);
  expect(phones.filter((phone) => !/^\+1[2-9]9\d[2-9]\d{6}$/.test(phone))).toEqual([]);
});

test('no test makes its own phone number by chance: use testPhone()', () => {
  expect(CHANCE_PHONE.test('phone: `+1941555${String(randomInt(10000)).padStart(4, "0")}`'.replace('randomInt', 'Math.random'))).toBe(true);
  const own = [...scripts('.'), ...scripts('helpers')]
    .filter((name) => name !== path.basename(__filename) && CHANCE_PHONE.test(fs.readFileSync(path.join(__dirname, name), 'utf8')));
  expect(own).toEqual([]);
});
