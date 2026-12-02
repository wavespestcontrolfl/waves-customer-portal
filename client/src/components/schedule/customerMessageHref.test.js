import { describe, expect, it, vi } from 'vitest';
import { customerMessageHref, navigateToCustomerMessages } from './customerMessageHref';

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

  it('navigates only when a valid link exists', () => {
    const navigate = vi.fn();
    expect(navigateToCustomerMessages(navigate, { customerPhone: '' })).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    expect(navigateToCustomerMessages(navigate, {
      customerPhone: '9415550100',
      customerId: '11111111-1111-4111-8111-111111111111',
    })).toBe(true);
    expect(navigate).toHaveBeenCalledWith(
      '/admin/communications?phone=9415550100&customerId=11111111-1111-4111-8111-111111111111',
    );
  });
});
