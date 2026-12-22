/**
 * Owner 2026-12-21: a whole-plan move (rescheduleSeries) tells the technician about the visit that was moved. 152 plan moves
 * since Oct 2 told nobody. One move is one notice: a replayed move, and a grouped stop's outer call, carry no `anchorBefore`.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/visit-hold', () => ({ guardHeldMove: jest.fn().mockResolvedValue(false), closeHoldBell: jest.fn() }));
jest.mock('../services/tech-visit-notifications', () => ({ notifyAssignmentChange: jest.fn(), notifyVisitRescheduled: jest.fn() }));

const SmartRebooker = require('../services/rebooker');
const notices = require('../services/tech-visit-notifications');

const SERVICE = { id: 'visit-1', technician_id: 'tech-1', scheduled_date: '2027-01-20', window_start: '09:00:00', window_end: '10:00:00' };
const MOVED = {
  success: true, seriesMoveId: 'move-1', anchorBefore: SERVICE,
  rescheduledOccurrences: [
    { id: 'visit-1', date: '2027-01-21', windowStart: '13:00', windowEnd: '14:00' },
    { id: 'visit-2', date: '2027-04-21', windowStart: '13:00', windowEnd: '14:00' },
  ],
};
const move = async (core, options = {}) => {
  jest.spyOn(SmartRebooker, 'rescheduleSeriesCore').mockResolvedValue(core);
  return SmartRebooker.rescheduleSeries('visit-1', '2027-01-21', null, 'customer_request', 'customer_self_serve', options);
};

describe('a whole-plan move and the technician', () => {
  afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });

  test('one notice, for the visit that was moved, and the old row never reaches the caller', async () => {
    const result = await move(MOVED);
    expect(notices.notifyVisitRescheduled.mock.calls).toEqual([[{
      visitId: 'visit-1', technicianId: 'tech-1', actorId: 'customer_self_serve',
      previous: { date: '2027-01-20', windowStart: '09:00:00', windowEnd: '10:00:00' },
      snapshot: { date: '2027-01-21', windowStart: '13:00', windowEnd: '14:00' },
    }]]);
    expect(result).not.toHaveProperty('anchorBefore');
    expect(result).toMatchObject({ success: true, seriesMoveId: 'move-1' });
  });

  test('a move that changes the technician sends the moved-off and new-visit pair instead', async () => {
    await move(MOVED, { technicianId: 'tech-2', actorId: 'owner-1' });
    expect(notices.notifyVisitRescheduled).not.toHaveBeenCalled();
    expect(notices.notifyAssignmentChange).toHaveBeenCalledWith(expect.objectContaining({ visitId: 'visit-1', fromTechId: 'tech-1', toTechId: 'tech-2', actorId: 'owner-1' }));
  });

  test.each([
    ['a replayed move', { ...MOVED, anchorBefore: undefined, replayed: true }, {}],
    ['a caller that asked for no notice', MOVED, { suppressTechNotice: true }],
    ['a visit nobody is assigned to', { ...MOVED, anchorBefore: { ...SERVICE, technician_id: null } }, {}],
    ['a visit that kept its own day and time', { ...MOVED, rescheduledOccurrences: [{ id: 'visit-1', date: '2027-01-20', windowStart: '09:00', windowEnd: '10:00' }] }, {}],
  ])('no notice for %s', async (_, core, options) => {
    await move(core, options);
    expect(notices.notifyVisitRescheduled).not.toHaveBeenCalled();
    expect(notices.notifyAssignmentChange).not.toHaveBeenCalled();
  });
});
