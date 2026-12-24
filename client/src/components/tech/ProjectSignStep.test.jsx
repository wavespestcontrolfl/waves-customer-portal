// @vitest-environment jsdom
// The order the sign step offers its sends in, and when it offers none. Billing follows this order.
import { describe, expect, it } from 'vitest';
import { signStepActions } from './ProjectSignStep';

const signed = { signature: { signed: true }, projectDetail: { report_payment_hold_available: true } };
const keys = (step, options = {}) => signStepActions({ ...signed, ...step }, options).map(([key]) => key);
const labels = (step, options = {}) => signStepActions({ ...signed, ...step }, options).map(([, label]) => label);
const card = { savedCardLabel: 'Visa •••• 4242' };

describe('signStepActions', () => {
  it('charges a card on file first, and puts the hold first without one', () => {
    expect(keys({}, card)).toEqual(['card', 'invoice', 'hold']);
    expect(keys({})).toEqual(['hold', 'invoice']);
    expect(keys({ projectDetail: {} })).toEqual(['invoice']);
  });

  it('offers nothing before the licensee signs, and nothing once a send has an unclear outcome', () => {
    expect(keys({ signature: null }, card)).toEqual([]);
    expect(keys({ heldSendStopped: true }, card)).toEqual([]);
  });

  it('never offers an invoice for a visit with nothing left to bill', () => {
    expect(labels({}, { ...card, reportOnly: true })).toEqual(['Send report & finish service']);
    expect(labels({ requiresSignature: false, signature: null }, { reportOnly: true })).toEqual(['Send certificate & finish service']);
  });

  it('leaves one way on after money moved, and it neither charges nor bills again', () => {
    expect(labels({ cardCompletion: { charged: true } }, card)).toEqual(['Deliver & finish']);
    expect(labels({ cardCompletion: { charged: true, reportSent: true } }, card)).toEqual(['Finish service']);
    expect(labels({ invoiceDelivery: { sent: true } }, card)).toEqual(['Finish service']);
  });

  it('offers a technician the signed report alone, once, and never a charge or an invoice', () => {
    const technician = { ...card, officeCompletes: false };
    expect(labels({}, technician)).toEqual(['Send report']);
    expect(labels({ signature: null }, technician)).toEqual([]);
    expect(labels({ reportOnlyDelivery: { sent: true } }, technician)).toEqual([]);
    expect(labels({ heldSendStopped: true }, technician)).toEqual([]);
  });

  it('locks the charge when its result is unknown', () => {
    expect(signStepActions({ ...signed, cardCompletion: { blocked: true, charged: false } }, card)).toEqual([
      ['card', 'Payment needs verification — do not retry'],
    ]);
  });
});
