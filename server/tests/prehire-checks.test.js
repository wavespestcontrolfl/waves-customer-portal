const { PREHIRE_CHECK_KEYS, normalizePrehireChecks, applyPrehireCheckPatch } = require('../services/prehire-checks');

describe('prehire-checks service', () => {
  test('normalizePrehireChecks returns all five allowlisted items even for empty/malformed storage', () => {
    for (const raw of [null, undefined, '', '{bad json', [], {}]) {
      const normalized = normalizePrehireChecks(raw);
      expect(Object.keys(normalized)).toEqual(PREHIRE_CHECK_KEYS);
      for (const key of PREHIRE_CHECK_KEYS) {
        expect(normalized[key]).toEqual({ done: false, checked_at: null, initials: null, note: null, by: null });
      }
    }
  });

  test('checking stamps checked_at, initials, note and actor; editing note preserves original checked_at', () => {
    const t1 = new Date('2026-12-15T14:00:00.000Z');
    const t2 = new Date('2026-12-16T09:00:00.000Z');
    const first = applyPrehireCheckPatch({}, { key: 'fdle_reviewed', done: true, initials: 'AB', note: 'FDLE clear' }, { technicianId: 'tech-1', now: t1 });
    expect(first.changed).toBe(true);
    expect(first.statusChanged).toBe(true);
    expect(first.entry).toEqual({ done: true, checked_at: t1.toISOString(), initials: 'AB', note: 'FDLE clear', by: 'tech-1' });

    const edited = applyPrehireCheckPatch(first.next, { key: 'fdle_reviewed', done: true, note: 'Updated filing ref' }, { technicianId: 'tech-1', now: t2 });
    expect(edited.changed).toBe(true);
    expect(edited.statusChanged).toBe(false);
    expect(edited.entry.checked_at).toBe(t1.toISOString());
    expect(edited.entry.initials).toBe('AB');
    expect(edited.entry.note).toBe('Updated filing ref');
  });

  test('unchecking clears checked_at and initials and marks statusChanged', () => {
    const checked = applyPrehireCheckPatch({}, { key: 'part2_signed', done: true, initials: 'AB', note: 'Signed' }, { technicianId: 'tech-1', now: new Date('2026-12-15T14:00:00.000Z') });
    const unchecked = applyPrehireCheckPatch(checked.next, { key: 'part2_signed', done: false }, { technicianId: 'tech-1' });
    expect(unchecked.changed).toBe(true);
    expect(unchecked.statusChanged).toBe(true);
    expect(unchecked.entry).toEqual({ done: false, checked_at: null, initials: null, note: null, by: null });
  });

  test('fails closed with 400 on invalid keys, types, or length caps', () => {
    for (const payload of [null, [], { key: 'social_media', done: true }, { key: 'fdle_reviewed', done: 'yes' }, { key: 'fdle_reviewed', done: true, initials: 123 }, { key: 'fdle_reviewed', done: true, initials: 'A'.repeat(11) }, { key: 'fdle_reviewed', done: true, note: ['bad'] }, { key: 'fdle_reviewed', done: true, note: 'x'.repeat(241) }]) {
      expect(() => applyPrehireCheckPatch({}, payload)).toThrow(expect.objectContaining({ status: 400 }));
    }
  });
});
