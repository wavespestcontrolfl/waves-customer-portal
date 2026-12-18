'use strict';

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

describe('contact-capabilities — identity vs view-only restriction & actor audit context', () => {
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
      slot: 1,
      name: 'Taylor Guest',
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

  it('keeps identity true and holder-only locks false even when a contact carries accessLevel=full_access', () => {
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
    // Hard holder-only locks stay false
    expect(caps.canCancelPlan).toBe(false);
    expect(caps.canManageContacts).toBe(false);
    expect(caps.canEditPrimaryProfile).toBe(false);
    expect(caps.canDeleteAccount).toBe(false);
    expect(caps.canViewAccountWideProperties).toBe(false);
    // Allowed on full_access routes, still denied on holder_only and unknown routes
    expect(contactMayReachRoute({ ...req, method: 'GET', baseUrl: '/api/billing', path: '/balance' })).toBe(true);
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

  it('automatically attaches portal_actor to recordAuditEvent metadata inside runWithPortalActor only', async () => {
    // Outside contact actor context: metadata stays untouched
    expect(getCurrentPortalActor()).toBeNull();
    expect(portalActorAuditMetadata()).toBeNull();
    await recordAuditEvent({
      actor_type: 'customer',
      actor_id: 'cust-1',
      action: 'billing.card_added',
      metadata: { last4: '4242' },
    });
    expect(db._inserted[0].row.metadata).toEqual({ last4: '4242' });

    // Inside contact actor context: portal_actor is injected automatically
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
    expect(db._inserted[1].row.metadata).toEqual({
      last4: '4242',
      portal_actor: {
        kind: 'contact',
        phone_key: '9415550199',
        slot: 1,
        name: 'Taylor Guest',
        access_level: 'view_only',
      },
    });
  });
});
