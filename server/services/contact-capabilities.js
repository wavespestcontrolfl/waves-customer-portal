'use strict';

/**
 * Canonical capability + actor resolver for customer portal sessions.
 *
 * Separates two distinct concerns that previously both tested `req.contactSession`:
 *   1. Identity (`isContactIdentity(req)`): WHO is acting (contact's own push
 *      device, own notification prefs, keyed non-PII actor fingerprint in
 *      audit logs, property-slot isolation). Stays true for EVERY contact.
 *   2. View-only restriction (`isViewOnlyContact(req)`): WHAT a view-only
 *      contact is blocked from. In PR 1 every contact session stays view_only
 *      (zero behavior change); PR 2 unlocks explicitly granted full-access
 *      contacts behind GATE_CONTACT_FULL_ACCESS.
 */

const { AsyncLocalStorage } = require('async_hooks');
const { CONTACT_ROUTE_TIERS, routeMatchesContactTier } = require('../config/contact-route-policy');
const { phoneFingerprint } = require('./service-contact-events');

const portalActorStore = new AsyncLocalStorage();

function resolvePortalActor(req = {}) {
  const customerId = req.customerId || (req.customer && req.customer.id) || null;
  const contact = req.contactSession;
  if (!contact) {
    return Object.freeze({ kind: 'holder', customerId, accessLevel: 'holder' });
  }
  const {
    phoneKey = null,
    slot = null,
    role = null,
    contactRole = null,
    accessLevel: rawLevel,
  } = contact;
  return Object.freeze({
    kind: 'contact',
    customerId,
    phoneKey,
    slot,
    role,
    contactRole,
    accessLevel: rawLevel === 'full_access' ? 'full_access' : 'view_only',
  });
}

function contactCapabilities(req) {
  const contact = req?.contactSession || null;
  if (!contact) {
    return Object.freeze({
      isContactIdentity: false,
      isViewOnlyContact: false,
      isFullAccessContact: false,
      routeTier: CONTACT_ROUTE_TIERS.HOLDER_ONLY,
      canManageVisits: true,
      canManageProperty: true,
      canManageBilling: true,
      canManageAutopay: true,
      canCancelPlan: true,
      canManageContacts: true,
      canEditPrimaryProfile: true,
      canDeleteAccount: true,
      canViewAccountWideProperties: true,
    });
  }
  const fullAccess = contact.accessLevel === 'full_access';
  return Object.freeze({
    isContactIdentity: true,
    isViewOnlyContact: !fullAccess,
    isFullAccessContact: fullAccess,
    routeTier: fullAccess ? CONTACT_ROUTE_TIERS.FULL_ACCESS : CONTACT_ROUTE_TIERS.VIEW_ONLY,
    canManageVisits: fullAccess,
    canManageProperty: fullAccess,
    canManageBilling: fullAccess,
    canManageAutopay: fullAccess,
    canCancelPlan: false,
    canManageContacts: false,
    canEditPrimaryProfile: false,
    canDeleteAccount: false,
    canViewAccountWideProperties: false,
  });
}

function isContactIdentity(req) {
  return Boolean(req?.contactSession);
}

function isViewOnlyContact(req) {
  return contactCapabilities(req).isViewOnlyContact;
}

function contactMayReachRoute(req, contactOverride = null) {
  const caps = contactCapabilities(contactOverride ? { contactSession: contactOverride } : req);
  if (!caps.isContactIdentity) return true;
  return routeMatchesContactTier(req, caps.routeTier);
}

function runWithPortalActor(actor, fn) {
  return portalActorStore.run(actor || null, fn);
}

function getCurrentPortalActor() {
  return portalActorStore.getStore() || null;
}

// Non-PII audit descriptor reusing service-contact-events.js keyed HMAC
// phoneFingerprint (fails closed to null without server secret; never logs
// contact names or phone digits into audit_log metadata).
function portalActorAuditMetadata(actor = getCurrentPortalActor()) {
  if (!actor || actor.kind !== 'contact') return null;
  const { slot = null, phoneKey = null, accessLevel = 'view_only' } = actor;
  return {
    kind: 'contact',
    slot,
    phone_fingerprint: phoneKey ? phoneFingerprint(phoneKey) : null,
    access_level: accessLevel,
  };
}

function attachPortalActorMetadata(metadata) {
  const portalActor = portalActorAuditMetadata();
  if (!portalActor || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  if (Object.prototype.hasOwnProperty.call(metadata, 'portal_actor')) return metadata;
  return { ...metadata, portal_actor: portalActor };
}

module.exports = {
  resolvePortalActor,
  contactCapabilities,
  isContactIdentity,
  isViewOnlyContact,
  contactMayReachRoute,
  runWithPortalActor,
  getCurrentPortalActor,
  portalActorAuditMetadata,
  attachPortalActorMetadata,
};
