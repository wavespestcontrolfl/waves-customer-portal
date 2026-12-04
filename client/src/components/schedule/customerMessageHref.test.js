import { describe, expect, it } from 'vitest';
import { buildScheduleMessageTarget, customerMessageHref } from './customerMessageHref';

describe('customerMessageHref', () => {
  it('builds a Messages deep link with phone and customerId without prefilling text', () => {
    const href = customerMessageHref({
      customerPhone: '(941) 555-0100',
      customerId: '11111111-1111-4111-8111-111111111111',
    });
    expect(href).toBe(
      '/admin/communications?phone=%28941%29+555-0100&customerId=11111111-1111-4111-8111-111111111111',
    );
    expect(href).not.toContain('body=');
    expect(href).not.toContain('draftId=');
  });

  it('supports snake_case phone and customer_id fields', () => {
    expect(customerMessageHref({
      customer_phone: '9415550199',
      customer_id: '22222222-2222-4222-8222-222222222222',
    })).toBe('/admin/communications?phone=9415550199&customerId=22222222-2222-4222-8222-222222222222');
  });

  it('returns null when no customer phone is present', () => {
    expect(customerMessageHref({ customerId: '11111111-1111-4111-8111-111111111111' })).toBeNull();
    expect(customerMessageHref({ customerPhone: '   ' })).toBeNull();
    expect(customerMessageHref(null)).toBeNull();
  });

  it('enforces customerId when requireCustomerId is set for technician routes', () => {
    expect(customerMessageHref({ customerPhone: '9415550100' }, { requireCustomerId: true })).toBeNull();
    expect(customerMessageHref({ customerPhone: '9415550100' })).toBe('/admin/communications?phone=9415550100');
  });

  it('builds a schedule message target only when eligible and keeps greetingFirstName null when unlinked', () => {
    expect(buildScheduleMessageTarget({ customerPhone: '' }, true)).toBeNull();
    expect(buildScheduleMessageTarget({ customerPhone: '9415550100' }, false)).toBeNull();
    expect(buildScheduleMessageTarget({
      customerName: 'New caller',
      customerFirstName: null,
      customerPhone: '9415550100',
      address: '10 Palm Ave, Bradenton',
      windowStart: '09:00',
      windowEnd: '10:00',
    }, true)).toEqual({
      customer: { id: null, firstName: 'New caller', lastName: '', phone: '9415550100' },
      greetingFirstName: null,
      subtitle: '9:00–10:00 AM · 10 Palm Ave, Bradenton',
    });
    expect(buildScheduleMessageTarget({
      customerId: '11111111-1111-4111-8111-111111111111',
      customerName: 'Avery Sample',
      customerFirstName: 'Avery',
      customerPhone: '9415550100',
      address: '10 Palm Ave, Bradenton',
      windowStart: '09:00',
      windowEnd: '10:00',
    }, false)).toEqual({
      customer: { id: '11111111-1111-4111-8111-111111111111', firstName: 'Avery Sample', lastName: '', phone: '9415550100' },
      greetingFirstName: 'Avery',
      subtitle: '9:00–10:00 AM · 10 Palm Ave, Bradenton',
    });
  });
});
