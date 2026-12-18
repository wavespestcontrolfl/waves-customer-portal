'use strict';

/**
 * Zero-dependency AsyncLocalStorage carrier for the current portal actor's
 * pre-computed non-PII audit descriptor. Kept separate from
 * contact-capabilities.js so server/services/audit-log.js never pulls
 * JWT/HMAC helpers into admin write handler import chains.
 */

const { AsyncLocalStorage } = require('async_hooks');

const portalActorStore = new AsyncLocalStorage();

function runWithPortalActor(actor, fn) {
  return portalActorStore.run(actor || null, fn);
}

function getCurrentPortalActor() {
  return portalActorStore.getStore() || null;
}

function portalActorAuditMetadata(actor = getCurrentPortalActor()) {
  if (!actor || actor.kind !== 'contact') return null;
  const { slot = null, phoneFingerprint: fp = null, accessLevel = 'view_only' } = actor;
  return {
    kind: 'contact',
    slot,
    phone_fingerprint: fp,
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
  runWithPortalActor,
  getCurrentPortalActor,
  portalActorAuditMetadata,
  attachPortalActorMetadata,
};
