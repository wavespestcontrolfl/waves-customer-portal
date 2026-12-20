const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const { noStore } = require('../middleware/no-store');

// Token-keyed contract data (names, addresses, signatures) — never cache.
router.use(noStore);
const { logAutopay } = require('../services/autopay-log');
const { documentRequiresSignature, hashContractToken, serializeContract } = require('../services/contracts');
const { frozenCustomerName, isLegacyUnverifiedContract, isThirdPartyContract } = require('../config/contract-third-party');
const logger = require('../services/logger');
const PaymentLifecycleEmail = require('../services/payment-lifecycle-email');
// Termite annual plan sign-before-pay (slice 3a) — see the /sign handler
// below. Reading the template key from the activation module (rather than
// a second literal here) keeps the two in lockstep.
const { ANNUAL_TEMPLATE_KEY: ANNUAL_TERMITE_TEMPLATE_KEY } = require('../services/termite-annual-activation');

// The commercial proposal agreement's template key (a literal, so this route
// does not load the service for every other contract).
const COMMERCIAL_AGREEMENT_TEMPLATE_KEY = 'service_agreement.commercial_pest';

// A signature pad's PNG is tens of KB; the byte cap keeps a hostile body from parking megabytes on the row. The pixel
// bounds follow what the signing page's pad really exports (DrawnSignaturePad: at most 1200px wide, 150px ×
// devicePixelRatio tall, well under a megapixel), not the WDO pad's wider defaults, so a decode stays small.
const DRAWN_SIGNATURE_LIMITS = Object.freeze({
  maxBytes: 512 * 1024,
  maxLabel: '512KB',
  maxWidth: 1600,
  maxHeight: 1000,
  maxPixels: 1200 * 1000,
});

// The public payload of a contract. A consumer notice issued from the estimate page
// (services/estimate-consumer-notice.js marks its snapshot) also carries fromEstimate: true, so the
// signing page can offer "Back to your estimate". The estimate id and token never leave the server.
const FROM_ESTIMATE_SOURCES = new Set(['estimate_consumer_notice']);
// A Commercial Pest Service Agreement issued from the proposal page offers the way back too: the first visit is
// picked back on the estimate page.
function publicContract(row) {
  const source = row.document_variables_snapshot?.estimate?.source;
  const fromEstimate = FROM_ESTIMATE_SOURCES.has(source)
    || source === require('../services/commercial-proposal-agreement').SNAPSHOT_SOURCE;
  const thirdParty = isThirdPartyContract(row);
  const customerDisplayName = thirdParty ? (frozenCustomerName(row, null, '') || null) : null;
  return {
    ...serializeContract(row, { includeAudit: false }),
    ...(fromEstimate ? { fromEstimate: true } : {}),
    ...(customerDisplayName ? { customerDisplayName } : {}),
  };
}

function validateContractSigningConsent(contract, {
  isAutopayAuthorization,
  agreeAuthorization,
  agreeDocumentTerms,
  req,
  now,
}) {
  if (isAutopayAuthorization) {
    if (!agreeAuthorization) return { error: { status: 400, body: { error: 'Payment authorization agreement is required.' } } };
    return { fields: {}, meta: {} };
  }
  if (!agreeDocumentTerms) return { error: { status: 400, body: { error: 'Document agreement is required.' } } };
  if (!documentRequiresSignature(contract)) return { error: { status: 400, body: { error: 'This document does not require a signature.' } } };
  return thirdPartySignUpdate(contract, req, now);
}

function thirdPartySignUpdate(contract, req, now) {
  if (isLegacyUnverifiedContract(contract)) {
    return { error: { status: 409, body: { error: 'This document link must be reissued by Waves before signing.', code: 'LEGACY_RECIPIENT_UNVERIFIED' } } };
  }
  if (!isThirdPartyContract(contract)) return { fields: {}, meta: {} };
  if (req.body?.agreeSigningAuthority !== true) {
    return { error: { status: 400, body: { error: 'Confirmation of signing authority is required.' } } };
  }
  return {
    fields: { signing_authority_attested: true, signing_authority_attested_at: now },
    meta: { recipientType: 'third_party', recipientRole: contract.recipient_role || null, agreeSigningAuthority: true },
  };
}

const publicLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

router.use(publicLimiter);

// A drawn signature costs an image decode, so each signing link gets its own small budget of drawing attempts. Only a
// body that carries a drawing on a well-formed link is counted: a typed-only signature is not, and a malformed link
// keeps its plain 404.
function hasDrawnSignature(req) {
  return req.body?.signatureImage != null && String(req.body.signatureImage).trim() !== '';
}
const drawnSignatureLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !hasDrawnSignature(req) || !publicTokenHash(req.params.token),
  keyGenerator: (req) => `contract-sign-drawn:${publicTokenHash(req.params.token)}`,
  message: { error: 'Too many signing attempts on this link. Please wait a few minutes and sign again.' },
});

function contractQuery(conn = db) {
  return conn('customer_contracts as cc')
    .leftJoin('payment_methods as pm', function joinContractPaymentMethod() {
      this.on('cc.payment_method_id', 'pm.id').andOn('cc.customer_id', 'pm.customer_id');
    })
    .leftJoin('document_templates as dt', 'cc.document_template_id', 'dt.id')
    .select(
      'cc.*',
      'pm.method_type',
      'pm.card_brand',
      'pm.last_four',
      'pm.bank_name',
      'pm.bank_last_four',
      'pm.stripe_payment_method_id',
      'dt.requires_signature as document_template_requires_signature',
      'dt.category as document_template_category',
      'dt.document_type as document_template_document_type',
      conn.raw(`CASE
        WHEN pm.method_type IN ('ach', 'us_bank_account') THEN CONCAT(COALESCE(pm.bank_name, 'Bank account'), ' ending ', COALESCE(pm.bank_last_four, '----'))
        WHEN pm.id IS NOT NULL THEN CONCAT(COALESCE(pm.card_brand, 'Card'), ' ending ', COALESCE(pm.last_four, '----'))
        ELSE NULL
      END as payment_method_label`)
    );
}

function publicTokenHash(token) {
  const value = String(token || '').trim();
  if (value.length < 32 || value.length > 160) return null;
  return hashContractToken(value);
}

async function loadByToken(token, conn = db) {
  const hash = publicTokenHash(token);
  if (!hash) return null;
  return contractQuery(conn).where('cc.share_token_hash', hash).first();
}

async function insertEvent(trx, contract, eventType, req, metadata = {}) {
  await trx('customer_contract_events').insert({
    contract_id: contract.id,
    customer_id: contract.customer_id,
    event_type: eventType,
    actor_type: isThirdPartyContract(contract) ? 'third_party' : 'customer',
    ip: req.ip || null,
    user_agent: req.get('user-agent') || null,
    metadata: JSON.stringify(metadata),
  });
}

function isExpired(contract) {
  return !!(contract?.share_token_expires_at && new Date(contract.share_token_expires_at) < new Date());
}

// Why a token read cannot be shown ({ status, body }), or null when it can.
function unavailableLink(contract) {
  if (!contract) return { status: 404, body: { error: 'Contract not found' } };
  if (isLegacyUnverifiedContract(contract)) {
    return { status: 409, body: { error: 'This document link must be reissued by Waves before signing.', code: 'LEGACY_RECIPIENT_UNVERIFIED' } };
  }
  if (isExpired(contract)) return { status: 410, body: { error: 'Contract link expired' } };
  if (contract.status === 'signed') return { status: 410, body: { error: 'Contract has already been signed', status: contract.status } };
  if (['cancelled', 'voided'].includes(contract.status)) {
    return { status: 410, body: { error: 'Contract is no longer available', status: contract.status } };
  }
  return null;
}

router.get('/:token', async (req, res, next) => {
  try {
    const contract = await loadByToken(req.params.token);
    const refusal = unavailableLink(contract);
    if (refusal) return res.status(refusal.status).json(refusal.body);

    if (contract.status === 'sent') {
      await db.transaction(async (trx) => {
        const updated = await trx('customer_contracts').where({ id: contract.id, status: 'sent' }).update({
          status: 'viewed',
          viewed_at: contract.viewed_at || new Date(),
          updated_at: new Date(),
        });
        if (updated) await insertEvent(trx, contract, 'viewed', req);
      });
    }

    // Read again for the response, and check it again: a signature or a link
    // rotation that committed since the first read burned or replaced this
    // token (the re-read finds no row, or a signed/cancelled one). That
    // answers like any spent link, never a server error.
    const latest = await loadByToken(req.params.token);
    const latestRefusal = unavailableLink(latest);
    if (latestRefusal) return res.status(latestRefusal.status).json(latestRefusal.body);

    // Branded PDF "review copy" served from this already-approved public
    // surface (/api/contracts/:token) via ?format=pdf — not a new route.
    // Signing nulls the single-use token, so signed contracts hit the 410
    // guard above; the executed copy is delivered by the post-sign email.
    if (req.query.format === 'pdf') {
      const customer = await db('customers')
        .where({ id: latest.customer_id })
        .first('first_name', 'last_name', 'company_name');
      const { generateContractPDF } = require('../services/pdf/contract-pdf');
      return generateContractPDF(latest, customer || {}, res, { signed: latest.status === 'signed' });
    }

    res.json({ contract: publicContract(latest) });
  } catch (err) { next(err); }
});

router.post('/:token/sign', drawnSignatureLimiter, async (req, res, next) => {
  try {
    const signedName = String(req.body?.signedName || '').trim();
    const initials = String(req.body?.initials || '').trim().slice(0, 20);
    const agreeElectronic = req.body?.agreeElectronic === true;
    const agreeAuthorization = req.body?.agreeAuthorization === true;
    const agreeDocumentTerms = req.body?.agreeDocumentTerms === true;

    if (signedName.length < 2) return res.status(400).json({ error: 'Typed signature is required.' });
    if (signedName.length > 180) return res.status(400).json({ error: 'Typed signature must be 180 characters or fewer.' });
    if (initials.length < 1) return res.status(400).json({ error: 'Initials are required.' });
    if (!agreeElectronic) return res.status(400).json({ error: 'Electronic signature consent is required.' });

    const now = new Date();
    const tokenHash = publicTokenHash(req.params.token);
    if (!tokenHash) return res.status(404).json({ error: 'Contract not found' });

    // Optional drawn signature from the page's signature pad. The typed name above stays the signature of
    // record; the image is additional evidence stamped into the executed PDF. Validated before any lock (type,
    // size, dimensions, magic bytes, visible ink) so a blank or malformed pad never reaches the row. It is decoded
    // only for a link that is live (sent or viewed, not expired) whose consent box is ticked: an unknown link
    // answers the same 404 first, and any other request skips the decode and gets the locked path's own refusal
    // below, exactly as a typed-only request does. The decode itself waits on a small process-wide budget.
    let signatureImage = null;
    let drawingNotChecked = false;
    if (hasDrawnSignature(req)) {
      const peek = await db('customer_contracts')
        .where({ share_token_hash: tokenHash })
        .first('id', 'status', 'contract_type', 'share_token_expires_at');
      if (!peek) return res.status(404).json({ error: 'Contract not found' });
      const consented = peek.contract_type === 'autopay_authorization' ? agreeAuthorization : agreeDocumentTerms;
      if (!isExpired(peek) && ['sent', 'viewed'].includes(peek.status) && consented) {
        const parsed = await require('../services/signature-image').parseSignatureImage(req.body.signatureImage, DRAWN_SIGNATURE_LIMITS);
        if (!parsed.ok) return res.status(parsed.status).json({ error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) });
        signatureImage = parsed.image;
      } else {
        drawingNotChecked = true;
      }
    }

    let response;
    await db.transaction(async (trx) => {
      // Lock-order alignment with the merge-undo (Codex #3109 r29): the
      // undo locks customers THEN customer_contracts; locking the contract
      // first here was an AB-BA that deadlock-aborted whichever
      // transaction was second. Resolve → lock the customer → lock the
      // contract (the unlocked peek only picks the lock key; every
      // decision below reads the LOCKED rows).
      const contractPeek = await trx('customer_contracts')
        .where({ share_token_hash: tokenHash })
        .first('id', 'customer_id', 'document_template_key', 'document_variables_snapshot');
      if (!contractPeek) {
        response = { status: 404, body: { error: 'Contract not found' } };
        return;
      }
      // Commercial proposal agreement (GATE_COMMERCIAL_PROPOSAL_SIGN): the customer-comms fence first, then the
      // customer row, then the estimate row, then the contract row — the agreement issuer's order (comms fence →
      // customers → estimates → leads → call_log → template → contracts). The fence is the one the manual commercial
      // win (estimate-manual-acceptance) holds before it locks the estimate and promotes the customer, so signing and
      // marking won serialize instead of deadlocking. Null for every other contract (the service is not even
      // loaded, and no fence is taken: their path is unchanged).
      const commercial = contractPeek.document_template_key === COMMERCIAL_AGREEMENT_TEMPLATE_KEY
        ? require('../services/commercial-proposal-agreement')
        : null;
      if (commercial && contractPeek.customer_id) {
        await require('../utils/customer-comms-lock').lockCustomerComms(trx, contractPeek.customer_id);
      }
      if (contractPeek.customer_id) {
        await trx('customers').where({ id: contractPeek.customer_id }).forUpdate().first('id');
      }
      const estimateLock = commercial ? await commercial.lockEstimateForSign(trx, contractPeek) : null;
      const locked = await trx('customer_contracts')
        .where({ id: contractPeek.id })
        .forUpdate()
        .first();

      if (!locked) {
        response = { status: 404, body: { error: 'Contract not found' } };
        return;
      }
      if (String(locked.customer_id || '') !== String(contractPeek.customer_id || '')) {
        // Repointed while we waited (a merge-undo) — retry rather than
        // proceeding under the wrong customer's lock.
        response = { status: 409, body: { error: 'This contract was just updated — please reload the page and try again.' } };
        return;
      }
      if (isExpired(locked)) {
        response = { status: 410, body: { error: 'Contract link expired' } };
        return;
      }
      if (locked.status === 'signed') {
        response = { status: 410, body: { error: 'Contract has already been signed', status: locked.status, alreadySigned: true } };
        return;
      }
      if (['cancelled', 'voided'].includes(locked.status)) {
        response = { status: 410, body: { error: 'Contract is no longer available', status: locked.status } };
        return;
      }

      // The signature is only good for the quote the contract shows: a proposal edited, an estimate closed, Net 30 dropped
      // or the gate thrown since it was issued cancels the stale contract (committed with this transaction) and refuses.
      if (estimateLock) {
        const stale = await commercial.refuseStaleSignature({ trx, contract: locked, estimateLock, req });
        if (stale) {
          response = { status: 409, body: { error: stale, code: 'proposal_changed' } };
          return;
        }
      }

      const contract = await contractQuery(trx).where('cc.id', locked.id).first();
      const isAutopayAuthorization = contract.contract_type === 'autopay_authorization';
      const thirdPartySign = validateContractSigningConsent(contract, { isAutopayAuthorization, agreeAuthorization, agreeDocumentTerms, req, now });
      if (thirdPartySign.error) { response = thirdPartySign.error; return; }
      if (isAutopayAuthorization && (!contract.payment_method_id || !contract.stripe_payment_method_id)) {
        response = { status: 409, body: { error: 'The selected payment method is no longer available for AutoPay.' } };
        return;
      }
      const customer = await trx('customers')
        .where({ id: contract.customer_id })
        .forUpdate()
        .first('id', 'active', 'deleted_at');
      if (!customer || customer.active === false || customer.deleted_at) {
        response = { status: 410, body: { error: 'Contract is no longer available for this customer.' } };
        return;
      }
      // The drawing was not checked because the link was not signable when the request arrived. If it is signable
      // now (a re-send landed in between), refuse rather than record the signature without the drawing the signer made.
      if (drawingNotChecked) {
        response = { status: 409, body: { error: 'This contract was just updated — please reload the page and sign again.' } };
        return;
      }

      const signed = await trx('customer_contracts')
        .where({ id: contract.id, share_token_hash: tokenHash })
        .whereIn('status', ['sent', 'viewed'])
        .where((builder) => {
          builder.whereNull('share_token_expires_at').orWhere('share_token_expires_at', '>', now);
        })
        .update({
          status: 'signed',
          signed_at: now,
          signed_name: signedName,
          recipient_initials: initials,
          ...(signatureImage ? { signature_image: signatureImage } : {}),
          signer_ip: req.ip || null,
          signer_user_agent: req.get('user-agent') || null,
          ...thirdPartySign.fields,
          share_token_hash: null,
          share_token_expires_at: null,
          updated_at: now,
        });
      if (signed !== 1) {
        response = { status: 409, body: { error: 'Contract could not be signed. Refresh and try again.' } };
        return;
      }

      await insertEvent(trx, contract, 'signed', req, {
        signedName,
        initials,
        drawnSignature: Boolean(signatureImage),
        agreeElectronic,
        agreementType: isAutopayAuthorization ? 'autopay_authorization' : 'document_terms',
        ...(isAutopayAuthorization ? { agreeAuthorization } : { agreeDocumentTerms }),
        ...thirdPartySign.meta,
      });

      if (isAutopayAuthorization && contract.payment_method_id) {
        // Shared Auto Pay lock protocol (#3556): the customer row is already
        // held FOR UPDATE above; re-verify the method row under lock right
        // before enabling. A portal removal holds customer + card FOR UPDATE
        // across its Stripe detach, so by the time we get here the row is
        // either present (safe to enroll) or gone (never point Auto Pay at
        // a deleted row). The signing itself rolls back with the 409.
        const methodLocked = await trx('payment_methods')
          .where({ id: contract.payment_method_id, customer_id: contract.customer_id })
          .forUpdate()
          .first('id');
        if (!methodLocked) {
          throw Object.assign(new Error('payment_method_removed'), {
            signResponse: { status: 409, body: { error: 'The selected payment method was just removed. Ask us for a new authorization link.', code: 'payment_method_removed' } },
          });
        }
        await trx('customers').where({ id: contract.customer_id }).update({
          autopay_enabled: true,
          autopay_payment_method_id: contract.payment_method_id,
          autopay_paused_until: null,
          autopay_pause_reason: null,
        });
        await trx('payment_methods').where({ customer_id: contract.customer_id }).update({ autopay_enabled: false, is_default: false });
        await trx('payment_methods').where({ id: contract.payment_method_id, customer_id: contract.customer_id }).update({ autopay_enabled: true, is_default: true });
      }

      if (isAutopayAuthorization && contract.stripe_payment_method_id) {
        await trx('payment_method_consents').insert({
          customer_id: contract.customer_id,
          payment_method_id: contract.payment_method_id,
          stripe_payment_method_id: contract.stripe_payment_method_id,
          source: 'contract_signing',
          consent_text_version: contract.consent_text_version,
          consent_text_snapshot: contract.consent_text_snapshot,
          ip: req.ip || null,
          user_agent: req.get('user-agent') || null,
        });
      }

      const updated = await contractQuery(trx).where('cc.id', contract.id).first();
      response = { status: 200, body: { contract: publicContract(updated), signed: true } };
    });

    if (!response) {
      return res.status(500).json({ error: 'Contract could not be signed.' });
    }
    if (response.status !== 200) {
      return res.status(response.status).json(response.body);
    }

    if (response.body.contract?.paymentMethodId) {
      await logAutopay(response.body.contract.customerId, 'autopay_enabled', {
        paymentMethodId: response.body.contract.paymentMethodId,
        details: { reason: 'contract_signed', contract_id: response.body.contract.id },
      });
      await logAutopay(response.body.contract.customerId, 'payment_method_changed', {
        paymentMethodId: response.body.contract.paymentMethodId,
        details: { reason: 'contract_signed', contract_id: response.body.contract.id },
      });
      PaymentLifecycleEmail.sendAutopayEnabled({
        customerId: response.body.contract.customerId,
        paymentMethodId: response.body.contract.paymentMethodId,
        enabledDate: new Date(),
        idempotencyKey: `payment.autopay_enabled:${response.body.contract.customerId}:${response.body.contract.paymentMethodId}:contract:${response.body.contract.id}`,
      }).catch((emailErr) => {
        logger.warn(`[contracts-public] autopay enabled email failed for contract ${response.body.contract.id}: ${emailErr.message}`);
      });
    }

    // Email the customer their signed branded PDF as a record. Signing
    // consumes the single-use token, so this email is their copy. Document-
    // library contracts only — autopay has its own confirmation email above.
    // Fire-and-forget: never block or fail the sign response on email.
    if (response.body.contract?.id && response.body.contract.contractType === 'document_template') {
      const { sendSignedContractCopy } = require('../services/contract-signed-email');
      // Send failures are handled (sanitized) inside the service; this catch
      // is a backstop for unexpected errors. Log only the contract id — never
      // the error body, which could echo the recipient email.
      sendSignedContractCopy(response.body.contract.id).catch(() => {
        logger.warn(`[contracts-public] signed-copy email errored for contract ${response.body.contract.id}`);
      });
    }

    // Termite annual plan sign-before-pay (slice 3a, owner ruling
    // 2026-09-24): signing the v3 annual agreement completes the deferred
    // prepay term + annual-fee invoice the accept-time converter parked.
    // AFTER the sign transaction above has committed — activation opens its
    // own transaction and locks the source estimate. Never throws out of
    // this route: activateTermiteAnnualPlanForSignedContract fails closed
    // (admin bell + estimate stays 'awaiting_signature' for a retry) on any
    // error, and this call is additionally backstopped here. Inert for
    // every other contract — the activation module itself checks
    // document_template_key before doing anything.
    if (response.body.contract?.id && response.body.contract.documentTemplateKey === ANNUAL_TERMITE_TEMPLATE_KEY) {
      const { activateTermiteAnnualPlanForSignedContract } = require('../services/termite-annual-activation');
      // Deliberately detached (AGENTS.md's fire-and-forget rule) — `void`
      // marks that on purpose rather than letting it look like an
      // accidentally unawaited call.
      void activateTermiteAnnualPlanForSignedContract({ contractId: response.body.contract.id, trigger: 'signature' }).catch((err) => {
        logger.error(`[contracts-public] termite annual plan activation errored for contract ${response.body.contract.id}: ${err.message}`);
      });
    }

    // Termite annual protection agreements get a certified-operator
    // countersignature as a RECORD step after the customer signs (owner
    // ruling 2026-09-25, A-14) — ring the admin bell so Adam knows to
    // countersign on the Contracts page. Staff-only; no customer comms, and
    // this never gates activation/charging (that stays on the customer's
    // own signature above). Fire-and-forget, deduped per contract.
    const signedContract = response.body.contract;
    if (signedContract?.id && signedContract.documentTemplateKey === ANNUAL_TERMITE_TEMPLATE_KEY) {
      const { raiseAdminAlert } = require('../services/admin-alert-compose');
      const { fitAction } = require('../services/admin-alert-names');
      // bell:true — a customer signing is a customer acting (same site tag
      // accepted estimates use), so GATE_ADMIN_BELL_POLICY never silences
      // the one prompt to countersign. 'customer' is a registered,
      // owner-overridable category (codex #4842 r1 P2).
      void raiseAdminAlert('customer', {
        area: 'Customers',
        action: fitAction('Customers', signedContract.signedName, [
          (n) => `countersign ${n}'s termite agreement`,
          (n) => `countersign ${n}'s agreement`,
        ]),
        why: 'They signed the annual termite agreement, which needs your certified-operator countersignature.',
        severity: 'needs-you',
        link: '/admin/contracts?tab=requests&status=signed',
        subject: { type: 'customer', id: signedContract.customerId },
        doneWhen: 'contract_countersigned',
        who: 'person',
      }, {
        bell: true,
        dedupeKey: `termite-annual-countersign:${signedContract.id}`,
        metadata: { customerId: signedContract.customerId, contractId: signedContract.id },
      }).catch((notifyErr) => {
        logger.warn(`[contracts-public] countersign bell failed for contract ${signedContract.id}: ${notifyErr.message}`);
      });
    }

    // Commercial proposal agreement (GATE_COMMERCIAL_PROPOSAL_SIGN): after the
    // commit, tell the office the signature is in so they mark the estimate won
    // and schedule the first visit. The estimate is not touched. Inert for every
    // other contract: the service reads the estimate marker only an agreement it
    // issued carries, so a signature collected before a kill still reaches the
    // office. Never throws out of this route (the service catches and logs).
    // An agreement on Auto Pay (GATE_COMMERCIAL_AUTOPAY) first gets its next step,
    // the Auto Pay setup link minted inline (nothing is sent, nothing is charged),
    // awaited so the office alert reads whether Auto Pay is on yet; null for every
    // other contract and the response is unchanged.
    let autopaySetup = null;
    if (signedContract?.id && signedContract.documentTemplateKey === COMMERCIAL_AGREEMENT_TEMPLATE_KEY) {
      const commercialAgreement = require('../services/commercial-proposal-agreement');
      autopaySetup = await commercialAgreement.autopayNextStep({ contractId: signedContract.id });
      void commercialAgreement.handleAgreementSigned({ contractId: signedContract.id }).catch((err) => {
        logger.warn(`[contracts-public] commercial agreement signed hook errored for contract ${signedContract.id}: ${err.message}`);
      });
    }

    res.json(autopaySetup ? { ...response.body, autopaySetup } : response.body);
  } catch (err) {
    // A locked re-verify inside the signing transaction rolled it back
    // with a customer-facing status (payment_method_removed).
    if (err?.signResponse) return res.status(err.signResponse.status).json(err.signResponse.body);
    next(err);
  }
});

module.exports = router;
