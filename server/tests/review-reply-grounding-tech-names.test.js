const { loadActiveTechFirstNames } = require('../services/review-reply/grounding');

describe('loadActiveTechFirstNames', () => {
  test('queries only active field-dispatchable technicians and deduplicates first names', async () => {
    const select = jest.fn(async () => [
      { name: 'Adam Benetti' },
      { name: 'Matt Belanger' },
      { name: 'Adam Smith' },
      { name: '   ' },
    ]);
    const where = jest.fn(() => ({ select }));
    const conn = jest.fn((table) => {
      expect(table).toBe('technicians');
      return { where };
    });

    const names = await loadActiveTechFirstNames(conn);
    expect(where).toHaveBeenCalledWith({ active: true, field_dispatchable: true });
    expect(select).toHaveBeenCalledWith('name');
    expect(names).toEqual(['Adam', 'Matt']);
  });
});
