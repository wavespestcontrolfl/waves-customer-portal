const { missingDocuments, documentLink } = require('../services/product-missing-documents');

const link = 'https://maker.example/label.pdf#page=2';

test.each([
  [{ label_url: link, sds_url: link }, []],
  [{ label_url: null, sds_url: link }, ['No label']],
  [{ label_url: link, sds_url: '  ' }, ['No safety sheet']],
  [{ category: 'fertilizer' }, ['No label', 'No safety sheet']],
  [{ category: 'Supplies' }, []],
  [{ category: 'rodent_trap', name: 'Victor Mouse Snap Trap', label_url: link }, []],
  [{ category: 'rodent_trap', name: 'Victor Mouse Snap Trap' }, ['No label']],
  [{ category: 'herbicide', active: false }, []],
])('%p is missing %p', (product, missing) => {
  expect(missingDocuments(product)).toEqual(missing);
});

describe('saving a document link', () => {
  test('a pasted link is trimmed and a blank one clears', () => {
    expect(documentLink(` ${link} `, 'Label')).toBe(link);
    expect(documentLink(' ', 'Label')).toBeNull();
  });

  test.each(['maker.example/label.pdf', 'http://maker.example/a.pdf', 'javascript:alert(1)', 'https://maker.example/a b.pdf', 'https://', `https://maker.example/${'a'.repeat(500)}`])('%p is refused', (value) => {
    expect(() => documentLink(value, 'Safety sheet')).toThrow(expect.objectContaining({ statusCode: 400, message: expect.stringContaining('Safety sheet link must start with https://') }));
  });
});
