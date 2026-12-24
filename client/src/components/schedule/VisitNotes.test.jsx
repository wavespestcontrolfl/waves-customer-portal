// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import VisitNotes, { visitNoteRows } from './VisitNotes';

afterEach(cleanup);
const rowsOf = (...propertyAlerts) => visitNoteRows({ propertyAlerts }).map((r) => [r.label, r.text, r.warn]);

describe('visit notes', () => {
  it('shows one labeled row per fact, without the call date', () => {
    expect(rowsOf(
      { type: 'pet', text: '[call 2026-12-22] Dog: ask tenant to kennel before treating' },
      { type: 'access', text: '[call 2026-12-22] Unit B: in back, take left walkway | Access: tenant John' },
    )).toEqual([
      ['Dog', 'ask tenant to kennel before treating', false],
      ['Unit B', 'in back, take left walkway', false],
      ['Access', 'tenant John', false],
    ]);
  });

  it('keeps an older full-sentence note whole, under a label for its kind', () => {
    expect(rowsOf({ type: 'access', text: '[call Wed Aug 12] Unit B is in the rear. Use the left walkway.\n[call Sun Aug 16] Tenant is the contact.' }))
      .toEqual([['Access', 'Unit B is in the rear. Use the left walkway.', false], ['Access', 'Tenant is the contact.', false]]);
  });

  it('puts sensitivity, do-not-spray and opt-out warnings first, in full', () => {
    expect(rowsOf(
      { type: 'pet', text: 'Two cats' },
      { type: 'chemical', text: '[call 2026-11-02] Caller reports: daughter has asthma, reacts to sprays' },
      { type: 'special', text: '[call 2026-11-02] Kids/elderly at home: two toddlers\n[call 2026-11-02] Do not spray: koi pond' },
      { type: 'service_pref', text: 'EXTERIOR ONLY — no interior treatment' },
    )).toEqual([
      ['Sensitivity', 'daughter has asthma, reacts to sprays', true],
      ['Do not spray', 'koi pond', true],
      ['Service', 'EXTERIOR ONLY — no interior treatment', true],
      ['Pets', 'Two cats', false],
      ['Kids/elderly at home', 'two toddlers', false],
    ]);
  });

  it('drops a fact repeated on a later call and ignores gate codes, which have their own line', () => {
    expect(rowsOf(
      { type: 'gate', text: 'Gate: 1234' },
      { type: 'access', text: '[call 2026-12-01] Access: tenant John\n[call 2026-12-09] Access: tenant John' },
    )).toEqual([['Access', 'tenant John', false]]);
  });

  it('says which call each fact came from, on every part of its line, and nothing for a note with no call', () => {
    const rows = visitNoteRows({ propertyAlerts: [
      { type: 'access', text: '[call 2026-12-20] Unit B: in back | Access: tenant John\n[call Wed Aug 12] Use the left walkway\nKnock first' },
    ] });
    expect(rows.map((r) => r.source)).toEqual(['call, Dec 20', 'call, Dec 20', 'call, Aug 12', null]);
  });

  it('draws nothing for a visit with no notes', () => {
    render(<VisitNotes rows={visitNoteRows({})} />);
    expect(screen.queryByTestId('visit-notes')).toBeNull();
  });
});
