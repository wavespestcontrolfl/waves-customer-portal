'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-contact-capabilities';

jest.mock('../models/db', () => {
  const inserted = [];
  const fn = jest.fn((table) => ({
    insert: jest.fn((row) => {
      inserted.push({ table, row });
      return {
        returning: jest.fn().mockResolvedValue([{ id: 'audit-1' }]),
        then: (resolve) => resolve([{ id: 'audit-1' }]),
      };
    }),
  }));
  fn._inserted = inserted;
  return fn;
});

const db = require('../models/db');
const { recordAuditEvent } = require('../services/audit-log');
const { phoneFingerprint } = require('../services/service-contact-events');
const {
  resolvePortalActor,
  contactCapabilities,
  isContactIdentity,
  isViewOnlyContact,
  contactMayReachRoute,
  runWithPortalActor,
  getCurrentPortalActor,
  portalActorAuditMetadata,
} = require('../services/contact-capabilities');

describe('contact-capabilities — identity vs view-only restriction & keyed non-PII actor audit context', () => {
  beforeEach(() => {
    db._inserted.length = 0;
  });

  it('resolves holder sessions with full capabilities and no contact identity', () => {
    const req = { customerId: 'cust-1', contactSession: null };
    expect(resolvePortalActor(req)).toEqual({
      kind: 'holder',
      customerId: 'cust-1',
      accessLevel: 'holder',
    });
    expect(isContactIdentity(req)).toBe(false);
    expect(isViewOnlyContact(req)).toBe(false);
    const caps = contactCapabilities(req);
    expect(caps.canManageBilling).toBe(true);
    expect(caps.canCancelPlan).toBe(true);
    expect(caps.canDeleteAccount).toBe(true);
    expect(contactMayReachRoute({ ...req, method: 'DELETE', baseUrl: '/api/auth', path: '/account' })).toBe(true);
  });

  it('resolves view-only contact sessions with identity true and write capabilities false', () => {
    const req = {
      customerId: 'cust-1',
      contactSession: { phoneKey: '9415550199', slot: 1, name: 'Taylor Guest', role: 'service_contact', contactRole: 'spouse' },
    };
    expect(resolvePortalActor(req)).toEqual({
      kind: 'contact',
      customerId: 'cust-1',
      phoneKey: '9415550199',
      phoneFingerprint: phoneFingerprint('9415550199'),
      slot: 1,
      role: 'service_contact',
      contactRole: 'spouse',
      accessLevel: 'view_only',
    });
    expect(isContactIdentity(req)).toBe(true);
    expect(isViewOnlyContact(req)).toBe(true);
    const caps = contactCapabilities(req);
    expect(caps.canManageVisits).toBe(false);
    expect(caps.canManageBilling).toBe(false);
    expect(caps.canCancelPlan).toBe(false);
    expect(contactMayReachRoute({ ...req, method: 'GET', baseUrl: '/api/schedule', path: '' })).toBe(true);
    expect(contactMayReachRoute({ ...req, method: 'GET', baseUrl: '/api/billing', path: '/balance' })).toBe(false);
  });

  it('keeps identity true, holder-only locks false, and PR 1 non-view-only routes closed even if accessLevel=full_access', () => {
    const req = {
      customerId: 'cust-1',
      contactSession: { phoneKey: '9415550199', slot: 1, name: 'Taylor Guest', accessLevel: 'full_access' },
    };
    expect(isContactIdentity(req)).toBe(true);
    expect(isViewOnlyContact(req)).toBe(false);
    const caps = contactCapabilities(req);
    expect(caps.canManageVisits).toBe(true);
    expect(caps.canManageProperty).toBe(true);
    expect(caps.canManageBilling).toBe(true);
    expect(caps.canManageAutopay).toBe(true);
    expect(caps.canCancelPlan).toBe(false);
    expect(caps.canManageContacts).toBe(false);
    expect(caps.canEditPrimaryProfile).toBe(false);
    expect(caps.canDeleteAccount).toBe(false);
    expect(caps.canViewAccountWideProperties).toBe(false);
    // View-only routes stay open; holder_only & unclassified routes stay closed in PR 1
    expect(contactMayReachRoute({ ...req, method: 'GET', baseUrl: '/api/schedule', path: '' })).toBe(true);
    expect(contactMayReachRoute({ ...req, method: 'GET', baseUrl: '/api/billing', path: '/balance' })).toBe(false);
    expect(contactMayReachRoute({ ...req, method: 'POST', baseUrl: '/api/requests', path: '/cancel-resolution' })).toBe(false);
    expect(contactMayReachRoute({ ...req, method: 'DELETE', baseUrl: '/api/auth', path: '/account' })).toBe(false);
    expect(contactMayReachRoute({ ...req, method: 'POST', baseUrl: '/api/unclassified', path: '/write' })).toBe(false);
  });

  it('reads prototype getters (like Express req.path / req.method) without object spread loss', () => {
    const proto = {
      get method() { return 'GET'; },
      get baseUrl() { return '/api/auth'; },
      get path() { return '/me'; },
    };
    const req = Object.create(proto);
    expect(contactMayReachRoute(req, { phoneKey: '9415550199', slot: 1 })).toBe(true);
  });

  it('attaches keyed HMAC phone_fingerprint (zero PII, zero phone digits, zero name) inside runWithPortalActor only', async () => {
    expect(getCurrentPortalActor()).toBeNull();
    expect(portalActorAuditMetadata()).toBeNull();
    await recordAuditEvent({
      actor_type: 'customer',
      actor_id: 'cust-1',
      action: 'billing.card_added',
      metadata: { last4: '4242' },
    });
    expect(db._inserted[0].row.metadata).toEqual({ last4: '4242' });

    const actor = resolvePortalActor({
      customerId: 'cust-1',
      contactSession: { phoneKey: '9415550199', slot: 1, name: 'Taylor Guest' },
    });
    await runWithPortalActor(actor, async () => {
      await recordAuditEvent({
        actor_type: 'customer',
        actor_id: 'cust-1',
        action: 'billing.card_added',
        metadata: { last4: '4242' },
      });
    });
    const expectedFp = phoneFingerprint('9415550199');
    expect(expectedFp).toMatch(/^[0-9a-f]{64}$/);
    expect(db._inserted[1].row.metadata).toEqual({
      last4: '4242',
      portal_actor: {
        kind: 'contact',
        slot: 1,
        phone_fingerprint: expectedFp,
        access_level: 'view_only',
      },
    });
    const serialized = JSON.stringify(db._inserted[1].row.metadata);
    expect(serialized).not.toContain('9415550199');
    expect(serialized).not.toContain('0199');
    expect(serialized).not.toContain('Taylor Guest');
  });
});
