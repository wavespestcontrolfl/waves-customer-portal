import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finishedVisitNeeds } from './finished-visit-needs';
import { markPaidByTap } from './tap-paid-visits';

const user = vi.hoisted(() => ({ role: 'technician' }));
vi.mock('./adminAuth', () => ({ getAdminUser: () => user }));

const SENT = { completionSmsStatus: 'sent' };
const BILL = { ...SENT, invoiceId: 'inv-1', invoiceTotal: 120, invoiceStatus: 'sent' };
const FOLLOW_UP = { ...SENT, followupSuggestion: { required: true, suggestedDate: '2027-01-05' } };
const NEW_LEAD = { ...SENT, fieldSpotFlag: { status: 'created' } };

describe('what a finished visit still needs', () => {
  beforeEach(() => { user.role = 'technician'; });

  it.each([
    ['nothing left', SENT, {}, ''],
    ['an unpaid bill with no pay link sent', BILL, {}, 'payment due'],
    ['an unpaid bill on a screen that does not say where it collects', BILL, { collects: undefined }, 'payment due'],
    ['a pay link that did not go out', { ...BILL, completionSmsType: 'service_complete_with_invoice', completionSmsStatus: 'blocked' }, {}, 'payment due'],
    ['an unpaid bill whose pay link went out', { ...BILL, completionSmsType: 'service_complete_with_invoice' }, {}, 'payment due'],
    ['a bill taken on another screen', BILL, { collects: false }, ''],
    ['a paid bill', { ...BILL, invoiceStatus: 'paid' }, {}, ''],
    ['a prepaid bill', { ...BILL, invoiceStatus: 'prepaid' }, {}, ''],
    ['a report that did not go', { completionSmsStatus: 'blocked' }, {}, 'report not sent'],
    ['a report that goes later by itself', { completionSmsStatus: 'deferred' }, {}, ''],
    ['a text that did not go', { customerText: { sent: false, queued: false } }, {}, 'report not sent'],
    ['a follow-up this visit can book', FOLLOW_UP, { followupBooking: true }, 'follow-up to book'],
    ['a follow-up this visit cannot book', FOLLOW_UP, {}, ''],
    ['a product warning, which is for the office only', { ...SENT, completionAdvisories: ['Over the label ceiling'] }, {}, ''],
    ['a new lead, for a technician', NEW_LEAD, {}, ''],
    ['a bill and a product warning', { ...BILL, completionAdvisories: ['Over the label ceiling'] }, {}, 'payment due'],
  ])('%s', (_label, result, at, expected) => {
    expect(finishedVisitNeeds(result, { visitId: 'visit-1', ...at })).toBe(expected);
  });

  it('a new lead, for an admin', () => {
    user.role = 'admin';
    expect(finishedVisitNeeds(NEW_LEAD, { visitId: 'visit-1' })).toBe('new lead');
  });

  it('the review code after Tap to Pay', () => {
    markPaidByTap('visit-tapped');
    expect(finishedVisitNeeds(SENT, { visitId: 'visit-tapped' })).toBe('review code');
  });
});
