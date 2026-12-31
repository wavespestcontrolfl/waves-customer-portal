/**
 * Unified communications service — thread + message helpers for the
 * `conversations` and `messages` tables.
 *
 * Every channel (voice, sms, email, voicemail, newsletter, system_note)
 * funnels through this service. PR 1 dual-writes from the Twilio inbound
 * webhooks; PR 2 cuts the inbox read path over and backfills history.
 *
 * See docs/design/DECISIONS.md (2026-04-18 entries) for the schema rationale.
 */

const db = require('../models/db');
const logger = require('../services/logger');
const { storedStatusRule } = require('./sms-delivery-status-order');
const { phoneIdentityKey } = require('../utils/phone');

function canAdvanceDeliveryStatus(current, incoming) {
  if (!incoming) return false;
  if (!current) return true;
  const rule = storedStatusRule(incoming);
  if (rule.replaceOnly) return rule.replaceOnly.includes(current);
  return !rule.keep.includes(current);
}

function phoneDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function phoneLookupKey(value) {
  const digits = phoneDigits(value);
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function whereEndpoint(query, endpoint) {
  if (endpoint) return query.where('our_endpoint_id', endpoint);
  return query.whereNull('our_endpoint_id');
}

async function lockPhoneThreadKeyWith(conn, { channel, ourEndpointId, contactPhone }) {
  const key = phoneLookupKey(contactPhone);
  if (!key) return '';
  await conn.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
    `conversation:${channel}:${ourEndpointId || ''}:${key}`,
  ]);
  return key;
}

// Serialize find-or-create for external-id contacts (FB Messenger etc.) the
// same way lockPhoneThreadKeyWith does for phones, so two near-simultaneous
// first DMs from a new contact can't both pass the read and then collide on the
// partial unique index (which would 500 a valid inbound DM).
async function lockExternalThreadKeyWith(conn, { channel, ourEndpointId, contactExternalId }) {
  if (!contactExternalId) return;
  await conn.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
    `conversation:${channel}:${ourEndpointId || ''}:ext:${contactExternalId}`,
  ]);
}

async function findUnknownPhoneThreadWith(conn, { channel, ourEndpointId, contactPhone }) {
  const key = phoneLookupKey(contactPhone);
  if (!key) return null;

  const query = conn('conversations')
    .whereNull('customer_id')
    .where({ channel })
    .whereRaw("RIGHT(regexp_replace(COALESCE(contact_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [key]);

  whereEndpoint(query, ourEndpointId || null);
  if (typeof query.forUpdate === 'function') query.forUpdate();
  return query.first();
}

function parseConversationMetadata(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

function extractPeerTriageEntry(thread, peerKey) {
  if (!thread) return null;
  const meta = parseConversationMetadata(thread.metadata);
  const peer = peerKey && meta.inbox_peer_triage?.[peerKey];
  if (peer && (peer.handledAt || peer.pinnedAt)) {
    return {
      handledAt: peer.handledAt || null,
      handledBy: peer.handledBy || null,
      pinnedAt: peer.pinnedAt || null,
    };
  }
  if (thread.inbox_handled_at || thread.inbox_pinned_at) {
    return {
      handledAt: thread.inbox_handled_at ? new Date(thread.inbox_handled_at).toISOString() : null,
      handledBy: thread.inbox_handled_by || null,
      pinnedAt: thread.inbox_pinned_at ? new Date(thread.inbox_pinned_at).toISOString() : null,
    };
  }
  return null;
}

function newerIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return new Date(a) >= new Date(b) ? a : b;
}

function mergePeerTriageEntries(dst, src) {
  if (!dst) return src;
  const srcHandledNewer = Boolean(src.handledAt && (!dst.handledAt || new Date(src.handledAt) >= new Date(dst.handledAt)));
  const handledAt = srcHandledNewer ? src.handledAt : dst.handledAt;
  const handledBy = srcHandledNewer ? src.handledBy : dst.handledBy;
  const rawPinnedAt = newerIso(dst.pinnedAt, src.pinnedAt);
  const pinnedAt = (rawPinnedAt && (!handledAt || new Date(rawPinnedAt) > new Date(handledAt)))
    ? rawPinnedAt
    : null;
  return { handledAt: handledAt || null, handledBy: handledBy || null, pinnedAt };
}

async function transferUnknownThreadInboxTriage(conn, unknownThread, targetThread, contactPhone) {
  const peerKey = phoneIdentityKey(contactPhone || unknownThread?.contact_phone);
  if (!peerKey) return null;
  const src = extractPeerTriageEntry(unknownThread, peerKey);
  if (!src) return null;
  const dstQuery = conn('conversations').where({ id: targetThread.id });
  if (typeof dstQuery.forUpdate === 'function') dstQuery.forUpdate();
  const lockedTarget = (await dstQuery.first()) || targetThread;
  const dst = extractPeerTriageEntry(lockedTarget, peerKey);
  const merged = mergePeerTriageEntries(dst, src);
  await conn('conversations')
    .where({ id: targetThread.id })
    .update({
      metadata: conn.raw(
        "jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{inbox_peer_triage}', COALESCE(metadata->'inbox_peer_triage', '{}'::jsonb), true), ARRAY['inbox_peer_triage', ?::text], ?::jsonb, true)",
        [peerKey, JSON.stringify(merged)],
      ),
      updated_at: new Date(),
    });
  return peerKey;
}

const STANDALONE_MSG_SQL = "(COALESCE(metadata->>'standalone_contact', 'false') = 'true' OR COALESCE(metadata->>'onsite_contact', 'false') = 'true')";

async function promoteUnknownPhoneThreadWith(conn, {
  customerId,
  channel,
  ourEndpointId,
  contactPhone,
  targetThread = null,
}) {
  if (!customerId || !contactPhone) return null;

  const unknownThread = await findUnknownPhoneThreadWith(conn, { channel, ourEndpointId, contactPhone });
  if (!unknownThread) return targetThread;

  const standaloneRow = parseConversationMetadata(unknownThread.metadata).standalone_contact === true
    ? { id: unknownThread.id }
    : await conn('messages').where({ conversation_id: unknownThread.id }).whereRaw(STANDALONE_MSG_SQL).first('id');
  // Never promote a standalone on-site contact thread (or inbound replies that landed on it)
  // into a customer's conversation; return targetThread so customer traffic stays isolated.
  if (standaloneRow?.id) return targetThread;

  if (targetThread) {
    await conn('messages')
      .where({ conversation_id: unknownThread.id })
      .update({ conversation_id: targetThread.id, updated_at: new Date() });

    const transferredPeerKey = await transferUnknownThreadInboxTriage(conn, unknownThread, targetThread, contactPhone);

    const closePatch = {
      status: 'closed',
      unknown_contact: false,
      contact_phone: null,
      contact_email: null,
      contact_label: null,
      updated_at: new Date(),
    };
    if (transferredPeerKey) {
      closePatch.inbox_pinned_at = null;
      closePatch.metadata = conn.raw(
        "COALESCE(metadata, '{}'::jsonb) #- ARRAY['inbox_peer_triage', ?::text]",
        [transferredPeerKey],
      );
    }

    await conn('conversations')
      .where({ id: unknownThread.id })
      .whereNull('customer_id')
      .update(closePatch);
    await refreshConversationStats(conn, targetThread.id);
    return targetThread;
  }

  const [promoted] = await conn('conversations')
    .where({ id: unknownThread.id })
    .whereNull('customer_id')
    .whereRaw("RIGHT(regexp_replace(COALESCE(contact_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLookupKey(contactPhone)])
    .update({
      customer_id: customerId,
      unknown_contact: false,
      contact_phone: null,
      contact_email: null,
      contact_label: null,
      updated_at: new Date(),
    })
    .returning('*');

  return promoted || unknownThread;
}

async function findOrCreateUnknownPhoneThreadWith(conn, {
  channel, ourEndpointId, contactPhone, contactLabel, standaloneContact,
}) {
  const existing = await conn('conversations')
    .where({ contact_phone: contactPhone, channel, our_endpoint_id: ourEndpointId || null })
    .whereNull('customer_id')
    .first();
  if (existing) {
    if (standaloneContact && parseConversationMetadata(existing.metadata).standalone_contact !== true) {
      await conn('conversations').where({ id: existing.id }).update({
        metadata: conn.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{standalone_contact}', 'true'::jsonb, true)"),
        updated_at: new Date(),
      });
    }
    return existing;
  }
  const [row] = await conn('conversations').insert({
    channel,
    our_endpoint_id: ourEndpointId || null,
    contact_phone: contactPhone,
    contact_label: contactLabel || null,
    unknown_contact: true,
    ...(standaloneContact ? { metadata: JSON.stringify({ standalone_contact: true }) } : {}),
  }).returning('*');
  return row;
}

/**
 * Find or create a conversation thread. Threads are unique per
 *   (customer_id, channel, our_endpoint_id) for known customers
 *   (contact_phone, channel, our_endpoint_id) for unknown contacts (phone)
 *   (contact_email, channel, our_endpoint_id) for unknown contacts (email)
 */
async function findOrCreateThreadWith(conn, {
  customerId,
  channel,
  ourEndpointId,
  contactPhone,
  contactEmail,
  contactExternalId,
  contactLabel,
  // Shared-phone link (codex #6268 r14): a text linked through the
  // shared-phone primary mark must NOT pull the number's earlier unknown
  // conversation (and every message in it, some of which may belong to the
  // other account on that phone) into this customer. Only the current
  // message joins the customer's thread; the unknown thread stays as it is.
  preserveUnknownThread = false,
  standaloneContact = false,
}) {
  if (!channel) throw new Error('findOrCreateThread: channel is required');

  if (contactPhone) {
    await lockPhoneThreadKeyWith(conn, { channel, ourEndpointId, contactPhone });
  }

  if (contactExternalId) {
    await lockExternalThreadKeyWith(conn, { channel, ourEndpointId, contactExternalId });
  }

  if (customerId) {
    const existing = await conn('conversations')
      .where({ customer_id: customerId, channel, our_endpoint_id: ourEndpointId || null })
      .first();
    if (existing) {
      if (contactPhone && !preserveUnknownThread) {
        await promoteUnknownPhoneThreadWith(conn, {
          customerId,
          channel,
          ourEndpointId,
          contactPhone,
          targetThread: existing,
        });
      }
      return existing;
    }
    if (contactPhone && !preserveUnknownThread) {
      const promoted = await promoteUnknownPhoneThreadWith(conn, {
        customerId,
        channel,
        ourEndpointId,
        contactPhone,
      });
      if (promoted) return promoted;
    }
    const [row] = await conn('conversations').insert({
      customer_id: customerId,
      channel,
      our_endpoint_id: ourEndpointId || null,
      unknown_contact: false,
    }).returning('*');
    return row;
  }

  if (contactPhone) {
    return findOrCreateUnknownPhoneThreadWith(conn, {
      channel, ourEndpointId, contactPhone, contactLabel, standaloneContact,
    });
  }

  if (contactEmail) {
    const existing = await conn('conversations')
      .where({ contact_email: contactEmail, channel, our_endpoint_id: ourEndpointId || null })
      .whereNull('customer_id')
      .first();
    if (existing) return existing;
    const [row] = await conn('conversations').insert({
      channel,
      our_endpoint_id: ourEndpointId || null,
      contact_email: contactEmail,
      contact_label: contactLabel || null,
      unknown_contact: true,
    }).returning('*');
    return row;
  }

  // External-id contact (no phone/email) — e.g. Facebook Messenger / Instagram,
  // keyed by the page-scoped address. Mirrors the email branch.
  if (contactExternalId) {
    const existing = await conn('conversations')
      .where({ contact_external_id: contactExternalId, channel, our_endpoint_id: ourEndpointId || null })
      .whereNull('customer_id')
      .first();
    if (existing) return existing;
    const [row] = await conn('conversations').insert({
      channel,
      our_endpoint_id: ourEndpointId || null,
      contact_external_id: contactExternalId,
      contact_label: contactLabel || null,
      unknown_contact: true,
    }).returning('*');
    return row;
  }

  throw new Error('findOrCreateThread: requires customerId, contactPhone, contactEmail, or contactExternalId');
}

async function findOrCreateThread(opts) {
  return db.transaction((trx) => findOrCreateThreadWith(trx, opts));
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function voiceMediaForCall(call) {
  if (!call?.recording_url) return [];
  return [{
    type: 'recording',
    url: call.recording_url,
    sid: call.recording_sid || null,
    duration_seconds: call.recording_duration_seconds || call.duration_seconds || null,
  }];
}

async function refreshConversationStats(conn, conversationId) {
  if (!conversationId) return;
  const stats = await conn('messages')
    .where({ conversation_id: conversationId })
    .select(
      conn.raw('COUNT(*)::int AS message_count'),
      conn.raw('MAX(created_at) AS last_message_at'),
      conn.raw("MAX(created_at) FILTER (WHERE direction = 'inbound') AS last_inbound_at")
    )
    .first();

  await conn('conversations')
    .where({ id: conversationId })
    .update({
      message_count: Number(stats?.message_count || 0),
      last_message_at: stats?.last_message_at || null,
      last_inbound_at: stats?.last_inbound_at || null,
      updated_at: new Date(),
    });
}

function voiceCallLinkFlags(call) {
  const callMeta = parseMetadata(call.metadata);
  const override = callMeta.customer_link_override;
  const isStandaloneOnSiteCall = !call.customer_id && callMeta.onsiteContact === true;
  const operatorUnlink = !!override && typeof override === 'object' && override.customer_id === null;
  // A referral partner's call leaves the customer it was dialed from the same way (call-referral-partner.js).
  const partnerUnlink = callMeta.referral_partner_unlinked === true;
  const explicitUnlink = !call.customer_id && (operatorUnlink || partnerUnlink);
  const otherParty = call.direction === 'outbound' ? call.to_phone : call.from_phone;
  // A form callback's to_phone is the staff phone it rang first.
  const contactPhone = partnerUnlink ? require('./call-referral-partner').contactPhoneOf(call) : otherParty;
  const messageMetadata = JSON.stringify({
    ...callMeta,
    ...(isStandaloneOnSiteCall ? { standalone_contact: true, onsite_contact: true } : {}),
    source: 'voice_message_sync',
  });
  return { isStandaloneOnSiteCall, explicitUnlink, messageMetadata, contactPhone };
}

// Strip any card-pause live supplement from a voice-message patch if the call
// was PAN-quarantined (serialized under message:voice:<sid> with purgeLiveUtterances).
async function stripQuarantinedSupplementFromPatch(trx, callSid, patch) {
  const { CARD_PAUSE_BLOCK_HEADER, stripCardPauseSupplement } = require('./card-pause-transcript-recovery');
  if (typeof patch.body !== 'string' || !patch.body.includes(CARD_PAUSE_BLOCK_HEADER)) return;
  const fresh = await trx('call_log').where('twilio_call_sid', callSid).first('transcription_metadata', 'metadata');
  const safeObj = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v) || {}; } catch { return {}; } };
  const live = safeObj(fresh?.metadata).live_transcription || {};
  if (safeObj(fresh?.transcription_metadata).pan_detected === true || live.quarantined_at || live.pan_detected === true) {
    patch.body = stripCardPauseSupplement(patch.body);
  }
}

async function syncVoiceMessageForCall(callSid, extraPatch = {}) {
  if (!callSid) return null;

  try {
    const call = await db('call_log').where('twilio_call_sid', callSid).first();
    if (!call) return null;
    // A voice-agent sandbox call (the dead GA# test number) is a test, and a
    // call to the tech voice line is a technician: neither is a customer
    // contact, so neither gets a unified message or an inbox thread.
    if (require('./voice-agent/relay-protocol').isInternalCallSource(call.source)) return null;

    const media = voiceMediaForCall(call);
    const duration = call.duration_seconds || call.recording_duration_seconds || null;
    const patch = {
      body: call.transcription || null,
      recording_sid: call.recording_sid || null,
      duration_seconds: duration,
      answered_by: call.answered_by || null,
      delivery_status: call.status || null,
      ...extraPatch,
      updated_at: new Date(),
    };
    // An EXPLICIT media: null in extraPatch means "clear the media" (PAN
    // quarantine heals) — auto-populate from the row's recording_url only
    // when the caller didn't address media at all (Codex #2676 round-16 P1:
    // the falsy check overwrote the null and reattached quarantined audio).
    const mediaExplicit = Object.prototype.hasOwnProperty.call(extraPatch, 'media');
    if (media.length && !mediaExplicit && !patch.media) patch.media = JSON.stringify(media);

    const direction = call.direction || 'inbound';
    const ourEndpointId = direction === 'outbound' ? call.from_phone : call.to_phone;
    const createdAt = call.created_at || new Date();
    // An operator's explicit unlink (metadata.customer_link_override with a
    // null customer_id) has to move the message OUT of the previous
    // customer's thread, or the recording and transcript stay in that
    // customer's history (Codex #3764 r1 P1). A plain NULL link — never
    // attributed, or cleared by the processor — is left where it is; the
    // relink sweep and the customer-linked branch below own those.
    const { isStandaloneOnSiteCall, explicitUnlink, messageMetadata, contactPhone } = voiceCallLinkFlags(call);

    return await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`message:voice:${call.twilio_call_sid}`]);
      await stripQuarantinedSupplementFromPatch(trx, call.twilio_call_sid, patch);
      const existing = await trx('messages').where({ channel: 'voice', twilio_sid: call.twilio_call_sid }).first();
      if (existing) {
        let sourceConversationId = null;
        let targetConversationId = null;

        if (call.customer_id) {
          const targetThread = await findOrCreateThreadWith(trx, {
            customerId: call.customer_id,
            channel: 'voice',
            ourEndpointId: ourEndpointId || null,
          });

          if (targetThread && targetThread.id !== existing.conversation_id) {
            patch.conversation_id = targetThread.id;
            sourceConversationId = existing.conversation_id;
            targetConversationId = targetThread.id;
          }
        } else if (explicitUnlink && contactPhone) {
          const contactThread = await findOrCreateThreadWith(trx, {
            customerId: null,
            channel: 'voice',
            ourEndpointId: ourEndpointId || null,
            contactPhone,
            standaloneContact: isStandaloneOnSiteCall,
          });
          if (contactThread && contactThread.id !== existing.conversation_id) {
            patch.conversation_id = contactThread.id;
            sourceConversationId = existing.conversation_id;
            targetConversationId = contactThread.id;
          }
        }

        const [updated] = await trx('messages')
          .where({ id: existing.id })
          .update(patch)
          .returning('*');
        if (sourceConversationId && targetConversationId) {
          await refreshConversationStats(trx, sourceConversationId);
          await refreshConversationStats(trx, targetConversationId);
        }
        return updated || existing;
      }

      const thread = await findOrCreateThreadWith(trx, {
        customerId: call.customer_id || null,
        channel: 'voice',
        ourEndpointId: ourEndpointId || null,
        contactPhone: call.customer_id ? null : contactPhone,
        standaloneContact: isStandaloneOnSiteCall,
      });
      if (!thread) return null;

      const messageRow = {
        conversation_id: thread.id,
        channel: 'voice',
        direction,
        body: call.transcription || null,
        media: JSON.stringify(media),
        author_type: direction === 'outbound' ? 'admin' : 'customer',
        twilio_sid: call.twilio_call_sid,
        recording_sid: call.recording_sid || null,
        duration_seconds: duration,
        answered_by: call.answered_by || null,
        delivery_status: call.status || null,
        metadata: messageMetadata,
        created_at: createdAt,
        updated_at: new Date(),
      };
      for (const [key, value] of Object.entries(patch)) {
        if (key !== 'conversation_id' && value !== undefined) messageRow[key] = value;
      }

      const [message] = await trx('messages').insert(messageRow).returning('*');

      const updates = {
        last_message_at: createdAt,
        message_count: trx.raw('message_count + 1'),
        updated_at: new Date(),
      };
      if (direction === 'inbound') updates.last_inbound_at = createdAt;
      await trx('conversations').where({ id: thread.id }).update(updates);

      return message;
    });
  } catch (err) {
    logger.error(`[conversations] syncVoiceMessageForCall failed for ${callSid}: ${err.message}`);
    return null;
  }
}

/**
 * Append a message to a thread. Updates last_message_at, last_inbound_at
 * (when applicable), and the message_count counter.
 */
async function appendMessage(opts) {
  if (!opts.conversationId) throw new Error('appendMessage: conversationId required');
  if (!opts.channel) throw new Error('appendMessage: channel required');
  if (!opts.direction) throw new Error('appendMessage: direction required');
  if (!opts.authorType) throw new Error('appendMessage: authorType required');

  const createdAt = opts.createdAt || new Date();
  const metadata = { ...(opts.metadata || {}) };
  if (opts.channel === 'sms') {
    Object.assign(metadata, {
      sms_contact_phone: opts.contactPhone,
      sms_our_endpoint_id: opts.ourEndpointId,
    });
  }
  const row = {
    conversation_id: opts.conversationId,
    channel: opts.channel,
    direction: opts.direction,
    body: opts.body || null,
    subject: opts.subject || null,
    media: opts.media ? JSON.stringify(opts.media) : '[]',
    author_type: opts.authorType,
    admin_user_id: opts.adminUserId || null,
    agent_name: opts.agentName || null,
    twilio_sid: opts.twilioSid || null,
    recording_sid: opts.recordingSid || null,
    duration_seconds: opts.durationSeconds || null,
    answered_by: opts.answeredBy || null,
    delivery_status: opts.deliveryStatus || null,
    template_id: opts.templateId || null,
    coach_session_id: opts.coachSessionId || null,
    message_type: opts.messageType || null,
    ai_summary: opts.aiSummary || null,
    is_read: opts.isRead === true,
    read_at: opts.isRead === true ? (opts.readAt || new Date()) : null,
    read_by_admin_user_id: opts.readByAdminUserId || null,
    metadata: JSON.stringify(metadata),
    created_at: createdAt,
    updated_at: new Date(),
  };

  const appendWith = async (conn) => {
    const [msg] = await conn('messages').insert(row).returning('*');

    const update = {
      last_message_at: createdAt,
      message_count: conn.raw('message_count + 1'),
      updated_at: createdAt,
    };
    if (opts.direction === 'inbound') update.last_inbound_at = createdAt;

    await conn('conversations').where({ id: opts.conversationId }).update(update);
    return msg;
  };

  // opts.conn: a caller's open transaction (a portal message is saved with the item it answers).
  if (!opts.twilioSid) return appendWith(opts.conn || db);

  return await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`message:${opts.channel}:${opts.twilioSid}`]);
    if (opts.channel === 'sms' && opts.direction === 'inbound' && opts.contactPhone) {
      // The inbox read-clear holds this same phone lock. Take it before
      // committing the unified inbound row so a READ COMMITTED clear cannot
      // take its statement snapshot while this message is being inserted.
      // This transaction ends before the webhook's AI or bell dispatch.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`inbound_sms_bell_retarget:${opts.contactPhone}`]);
    }

    const existingQuery = trx('messages')
      .where({ channel: opts.channel, twilio_sid: opts.twilioSid });
    if (typeof existingQuery.forUpdate === 'function') existingQuery.forUpdate();
    const existing = await existingQuery.first();
    if (!existing) return appendWith(trx);

    const patch = { updated_at: new Date() };
    if (opts.body) patch.body = opts.body;
    if (opts.subject) patch.subject = opts.subject;
    if (opts.media) {
      const media = Array.isArray(opts.media) ? opts.media : [];
      if (media.length) patch.media = JSON.stringify(media);
    }
    if (opts.recordingSid) patch.recording_sid = opts.recordingSid;
    if (opts.durationSeconds) patch.duration_seconds = opts.durationSeconds;
    if (opts.answeredBy) patch.answered_by = opts.answeredBy;
    if (opts.deliveryStatus && (opts.channel !== 'sms' || canAdvanceDeliveryStatus(existing.delivery_status, opts.deliveryStatus))) {
      patch.delivery_status = opts.deliveryStatus;
    }
    if (opts.templateId) patch.template_id = opts.templateId;
    if (opts.coachSessionId) patch.coach_session_id = opts.coachSessionId;
    if (opts.messageType) patch.message_type = opts.messageType;
    if (opts.aiSummary) patch.ai_summary = opts.aiSummary;
    if (opts.isRead === true) {
      patch.is_read = true;
      patch.read_at = opts.readAt || new Date();
      patch.read_by_admin_user_id = opts.readByAdminUserId || null;
    }
    if (opts.metadata) {
      const nextMetadata = { ...opts.metadata };
      if (opts.channel === 'sms') {
        const persisted = typeof existing.metadata === 'string'
          ? JSON.parse(existing.metadata)
          : existing.metadata;
        Object.assign(nextMetadata, {
          sms_contact_phone: persisted?.sms_contact_phone,
          sms_our_endpoint_id: persisted?.sms_our_endpoint_id,
        });
      }
      patch.metadata = JSON.stringify(nextMetadata);
    }

    const [updated] = await trx('messages')
      .where({ id: existing.id })
      .update(patch)
      .returning('*');
    return updated || existing;
  });
}

/**
 * Convenience: find-or-create thread + append message in one call. The
 * webhook dual-writes use this; it never throws past the caller — DB
 * errors are logged and swallowed so a bug here cannot break inbound
 * delivery (Virginia's lifeline).
 */
async function recordTouchpoint(opts) {
  try {
    const thread = await findOrCreateThread({
      customerId: opts.customerId,
      channel: opts.channel,
      ourEndpointId: opts.ourEndpointId,
      contactPhone: opts.contactPhone,
      contactEmail: opts.contactEmail,
      contactExternalId: opts.contactExternalId,
      contactLabel: opts.contactLabel,
      preserveUnknownThread: opts.preserveUnknownThread === true,
      standaloneContact: opts.standaloneContact === true,
    });
    const message = await appendMessage({
      ...opts,
      conversationId: thread.id,
    });
    return { thread, message };
  } catch (err) {
    // Code only: the insert binds the message body and the phone, and a knex message and its stack carry both.
    logger.error(`[conversations] recordTouchpoint failed (code=${err?.code || 'none'})`);
    return null;
  }
}

/**
 * Update the message row matching a Twilio SID. Used when recording or
 * transcription callbacks arrive after the initial message was logged.
 * `refine` (optional) adds conditions to the UPDATE's WHERE.
 */
async function updateByTwilioSid(twilioSid, patch, refine = (query) => query) {
  if (!twilioSid) return null;
  try {
    const updated = await refine(db('messages').where({ twilio_sid: twilioSid })).update(patch).returning('*');
    return updated[0] || null;
  } catch (err) {
    logger.error(`[conversations] updateByTwilioSid failed (code=${err?.code || 'none'})`);
    return null;
  }
}

module.exports = {
  findOrCreateThread,
  findOrCreateThreadWith,
  appendMessage,
  recordTouchpoint,
  updateByTwilioSid,
  syncVoiceMessageForCall,
};
