import { describe, expect, it } from 'vitest';
import { lockMoveFields, lockOffered, lockSaveFields, lockSeed } from './AutoDispatchLockSwitch';

const visit = (over) => ({ windowStart: '08:00', autoDispatchLocked: false, customerAskedTime: null, ...over });
const box = (now, was) => ({ autoDispatchLocked: now, autoDispatchLockedWas: was });

describe('the one lock switch', () => {
  it('opens On for a staff lock, or an asked time while the visit has an arrival time', () => {
    expect(lockSeed(visit())).toBe(false);
    expect(lockSeed(visit({ autoDispatchLocked: true, windowStart: '' }))).toBe(true);
    expect(lockSeed(visit({ customerAskedTime: true }))).toBe(true);
    expect(lockSeed(visit({ customerAskedTime: true, windowStart: '' }))).toBe(false);
  });

  it('untouched on a visit that does not move: writes nothing', () => {
    for (const v of [visit(), visit({ autoDispatchLocked: true }), visit({ customerAskedTime: true }), visit({ customerAskedTime: false }),
      visit({ customerAskedTime: true, windowStart: '' })]) {
      const was = v.autoDispatchLocked;
      expect(lockSaveFields(v, lockSeed(v), { hasWindowStart: Boolean(v.windowStart) })).toEqual(box(was, was));
    }
  });

  it('pressed on a visit that does not move: On sets the staff lock, Off clears whatever held it', () => {
    expect(lockSaveFields(visit(), true)).toEqual(box(true, false));
    expect(lockSaveFields(visit({ autoDispatchLocked: true }), false)).toEqual(box(false, true));
    expect(lockSaveFields(visit({ customerAskedTime: true }), false)).toEqual({ ...box(false, false), releaseAskedTime: true });
    expect(lockSaveFields(visit({ autoDispatchLocked: true, customerAskedTime: true }), false)).toEqual({ ...box(false, true), releaseAskedTime: true });
  });

  it('clearing the arrival time ends the asked time, so a switch still On becomes the staff lock', () => {
    expect(lockSaveFields(visit({ customerAskedTime: true }), true, { hasWindowStart: false })).toEqual(box(true, false));
  });

  it('a moving save records On as the agreed time, and Off clears the staff lock too', () => {
    const moved = { moved: true };
    expect(lockSaveFields(visit(), true, moved)).toEqual({ ...box(false, false), customerAskedTime: true });
    expect(lockSaveFields(visit(), false, moved)).toEqual({ ...box(false, false), customerAskedTime: false });
    expect(lockSaveFields(visit({ autoDispatchLocked: true }), true, moved)).toEqual({ ...box(true, true), customerAskedTime: true });
    expect(lockSaveFields(visit({ autoDispatchLocked: true }), false, moved)).toEqual({ ...box(false, true), customerAskedTime: false });
  });

  it('a booster-month row offers no lock and writes none unless it moves', () => {
    const booster = visit({ isRecurring: false, recurringParentId: 'fixture-parent' });
    expect(lockOffered(booster)).toBe(false);
    expect(lockOffered({ ...booster, isRecurring: true })).toBe(true);
    expect(lockSaveFields(booster, true)).toEqual(box(false, false));
    expect(lockSaveFields(booster, true, { moved: true }).customerAskedTime).toBe(true);
  });

  it('a reschedule turned Off releases a staff lock already on the visit', () => {
    expect(lockMoveFields(visit(), true)).toEqual({ customerAskedTime: true });
    expect(lockMoveFields(visit(), false)).toEqual({ customerAskedTime: false });
    expect(lockMoveFields(visit({ autoDispatchLocked: true }), true)).toEqual({ customerAskedTime: true });
    expect(lockMoveFields(visit({ autoDispatchLocked: true }), false)).toEqual({ customerAskedTime: false, releaseStaffLock: true });
  });
});
