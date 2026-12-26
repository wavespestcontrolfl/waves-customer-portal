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

  it('ends with the last technician, not the sum of everyone', () => {
    expect(finishTimeOf([visit('14:00'), visit('14:00', { technicianId: 'b', estimatedDuration: 90 })], at('15:00'))).toBe('4:30 PM');
  });

  it('counts only what is left of a visit or a drive already begun', () => {
    expect(finishTimeOf([visit('14:00', { status: 'on_site', checkInTime: at('14:45').toISOString() })], at('15:00'))).toBe('3:45 PM');
    expect(finishTimeOf([visit('14:00', { status: 'en_route', enRouteAt: at('14:50').toISOString(), ...drive(20) })], at('15:00'))).toBe('4:10 PM');
  });

  it('says nothing once every visit is done, skipped or a no-show', () => {
    expect(finishTimeOf(['completed', 'skipped', 'no_show'].map((status) => visit('14:00', { status })), at('15:00'))).toBeNull();
  });
});
