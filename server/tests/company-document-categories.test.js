// Every category the upload form offers must be one the server takes (Insurance was added 2026-12-28).
const fs = require('fs');
const path = require('path');
const { ALLOWED_DOC_CATEGORIES } = require('../utils/staff-upload-validation');

test('the server takes every category of the document upload form', () => {
  const form = fs.readFileSync(path.join(__dirname, '../../client/src/pages/admin/staff/DocumentForms.jsx'), 'utf8');
  const offered = [...form.split('DOC_CATEGORIES = [')[1].split('];')[0].matchAll(/value: "([a-z0-9_]+)"/g)].map((m) => m[1]);
  expect(offered).toEqual(expect.arrayContaining(['license', 'insurance', 'sop', 'hr']));
  expect(offered.filter((value) => !ALLOWED_DOC_CATEGORIES.has(value))).toEqual([]);
});
