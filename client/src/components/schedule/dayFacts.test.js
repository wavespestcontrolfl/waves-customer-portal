import { describe, expect, it } from 'vitest';
import { finishTimeOf } from './dayFacts';

const at = (clock) => new Date(`2026-07-15T${clock}:00-04:00`);
const visit = (windowStart, more) => ({ technicianId: 'a', status: 'confirmed', estimatedDuration: 60, windowStart, ...more });
const drive = (min) => ({ driveInShown: true, driveFromPrevMin: min });

describe('finishTimeOf', () => {
  it('adds the drive to each stop still ahead', () => {
    expect(finishTimeOf([
      visit('13:00', { status: 'completed' }), visit('14:00', drive(10)), visit('15:00', drive(16)),
    ], at('15:43'))).toBe('6:09 PM');
  });

  it('counts one drive for two visits at one address', () => {
    expect(finishTimeOf([visit('14:00', drive(10)), visit('14:00', { driveFromPrevMin: 10 })], at('15:00'))).toBe('5:10 PM');
  });

  it('waits for a booked start that has not come yet', () => {
    expect(finishTimeOf([visit('09:00'), visit('16:00', drive(10))], at('08:00'))).toBe('5:00 PM');
  });

  it('does not wait for the hour of a job linked with the one before it', () => {
    expect(finishTimeOf([
      visit('10:00', { id: 'a', displayOrder: 0 }), visit('14:00', { displayOrder: 1, linkedBeside: 'a' }), visit('11:00', { displayOrder: 2, ...drive(10) }),
    ], at('10:00'))).toBe('1:10 PM');
  });

  it('waits for that hour when the job it is linked with is not on the list', () => {
    expect(finishTimeOf([visit('14:00', { displayOrder: 1, linkedBeside: 'gone' })], at('10:00'))).toBe('3:00 PM');
  });

  it('keeps the time of a linked job still open after the one it arrived with is finished', () => {
    const arrived = { checkInTime: at('09:00').toISOString() };
    const first = visit('09:00', { id: 'a', status: 'completed', ...arrived, checkOutTime: at('10:00').toISOString() });
    const second = visit('13:00', { id: 'b', status: 'on_site', ...arrived, linkedBeside: 'a' });
    expect(finishTimeOf([first, second], at('10:00'))).toBe('11:00 AM');
    expect(finishTimeOf([{ ...second, status: 'completed', checkOutTime: first.checkOutTime }, { ...first, status: 'on_site', checkOutTime: null }], at('10:00'))).toBe('11:00 AM');
  });

  it('ends with the last technician, not the sum of everyone', () => {
    expect(finishTimeOf([visit('14:00'), visit('14:00', { technicianId: 'b', estimatedDuration: 90 })], at('15:00'))).toBe('4:30 PM');
  });

  it('counts only what is left of a visit or a drive already begun', () => {
    expect(finishTimeOf([visit('14:00', { status: 'on_site', checkInTime: at('14:45').toISOString() })], at('15:00'))).toBe('3:45 PM');
    expect(finishTimeOf([visit('14:00', { status: 'en_route', enRouteAt: at('14:50').toISOString(), ...drive(20) })], at('15:00'))).toBe('4:10 PM');
  });

  it('gives the rest of a grouped stop its own time once one service is done', () => {
    const group = { visitId: 'v', checkInTime: at('09:00').toISOString() };
    expect(finishTimeOf([
      visit('09:00', { ...group, status: 'completed', checkOutTime: at('10:00').toISOString() }),
      visit('09:00', { ...group, status: 'on_site' }),
    ], at('10:00'))).toBe('11:00 AM');
  });

  it('drives back to a stop that was passed over', () => {
    const later = (more) => visit('14:00', { ...drive(20), ...more });
    const there = { status: 'on_site', checkInTime: at('15:00').toISOString() };
    expect(finishTimeOf([visit('13:00'), later(there)], at('15:00'))).toBe('5:20 PM');
    expect(finishTimeOf([visit('13:00'), later({ status: 'completed', checkOutTime: at('15:00').toISOString() })], at('15:00'))).toBe('4:20 PM');
    // Left at 3:00: 20 min there, an hour, 20 min back, an hour.
    expect(finishTimeOf([visit('13:00'), later({ status: 'en_route', enRouteAt: at('15:00').toISOString() })], at('15:00'))).toBe('5:40 PM');
  });

  it('says nothing once every visit is done, skipped or a no-show', () => {
    expect(finishTimeOf(['completed', 'skipped', 'no_show'].map((status) => visit('14:00', { status })), at('15:00'))).toBeNull();
  });
});
