jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn() }));
jest.mock('../services/notification-service', () => ({ markInboundSmsReadAdmin: jest.fn() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/admin-alert-names', () => ({ nameOnFileForPhone: jest.fn(async () => null) }));
const db = require('../models/db');
const { triggerNotification } = require('../services/notification-triggers');
const delivery = require('../services/sms-reply-alert-delivery');
const input = { From: '+12025550101', MessageSid: 'SM-synthetic-delivery', message: 'Synthetic SMS' };
let row, bell, receiptFailure, reads, mutations, priorReceipt, stampFailure, claimHeld;
const afterRead = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  row = { metadata: { sms_reply_eligible: true } };
  bell = null; receiptFailure = null; reads = []; mutations = []; priorReceipt = null; stampFailure = null; claimHeld = false;
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings,
    rows: sql.startsWith('INSERT INTO sms_reply_alert_claims') && !claimHeld ? [{ phone: bindings[0] }] : [] }));
  db.mockImplementation(table => {
    const query = { filter: null, prior: false };
    query.orderBy = () => query;
    for (const method of ['whereRaw', 'whereNot', 'where']) {
      query[method] = (...args) => {
        if (method === 'where' && typeof args[0] === 'object') query.filter = args[0];
        if (method === 'whereNot') query.prior = true;
        return query;
      };
    }
    query.first = async () => table === 'notifications' ? bell : table === 'messages'
      ? { is_read: reads.shift() || false } : query.prior ? priorReceipt : row;
    query.update = async patch => {
      mutations.push({ table, filter: query.filter, patch });
      if (patch.metadata) {
        const delta = JSON.parse(patch.metadata.bindings[0]);
        if (delta.sms_reply_alerted && receiptFailure) {
          if (receiptFailure === 'error') throw new Error('Receipt unavailable');
          return 0;
        }
        if (stampFailure && delta[stampFailure.marker]) {
          if (stampFailure.mode === 'error') throw new Error('Marker unavailable');
          return 0;
        }
        row.metadata = { ...row.metadata, ...delta };
      }
      return 1;
    };
    query.del = async () => { mutations.push({ table, filter: query.filter, deleted: true }); return 1; };
    return query;
  });
  triggerNotification.mockResolvedValue({ bellWritten: true, push: { sent: 0 } });
});
const dispatch = (args = {}) => delivery.dispatchUnknownSenderAlert({ ...input, afterRead, ...args });

test.each([
  ['bell', { bellWritten: true, push: null }, true, false],
  ['push only', { bellWritten: false, push: { sent: 1 } }, true, false],
  ['failed', { bellWritten: false, push: null }, false, false],
  ['production suppression', { bellWritten: false, push: null, suppressed: true }, false, true],
  ['policy suppression', { bellWritten: false, push: { sent: 0 }, policySilenced: true }, false, true],
])('%s confirms only actual delivery and records terminal suppression', async (_name, stats, confirmed, suppressed) => {
  triggerNotification.mockResolvedValueOnce(stats);
  await dispatch();
  expect(mutations.some(m => m.table === 'sms_reply_alert_claims' && m.patch)).toBe(confirmed);
  expect(row.metadata.sms_reply_alerted === true).toBe(confirmed);
  expect(row.metadata.sms_reply_suppressed === true).toBe(suppressed);
  if (suppressed) {
    await dispatch({ recovery: true });
    expect(triggerNotification).toHaveBeenCalledTimes(1);
  }
});

test.each(['error', 'missing row'])('committed delivery survives %s receipt loss without replay', async failure => {
  receiptFailure = failure;
  triggerNotification.mockImplementationOnce(async (_key, _payload, options) => {
    expect(options.dedupeKey).toBe(`sms-reply:${input.MessageSid}`);
    bell = { id: 'committed-bell', created_at: new Date() };
    return { bellWritten: true, push: { sent: 1 } };
  });
  await dispatch();
  expect(mutations.some(m => m.table === 'sms_reply_alert_claims' && m.patch)).toBe(false);
  receiptFailure = null;
  await dispatch({ recovery: true });
  expect(triggerNotification).toHaveBeenCalledTimes(1);
  expect(row.metadata.sms_reply_alerted).toBe(true);
  expect(mutations.some(m => m.table === 'sms_reply_alert_claims' && m.patch)).toBe(true);
});

test('old committed evidence repairs its original timestamp instead of restarting coverage', async () => {
  const created_at = new Date(Date.now() - 6 * 60 * 60 * 1000);
  bell = { id: 'retargeted-read-bell', created_at };
  await dispatch({ recovery: true });
  expect(triggerNotification).not.toHaveBeenCalled();
  expect(mutations.find(m => m.patch?.updated_at).patch.updated_at).toEqual(created_at);
  expect(mutations.find(m => m.table === 'sms_reply_alert_claims' && m.patch).patch.expires_at)
    .toEqual(new Date(created_at.getTime() + 4 * 60 * 60 * 1000));
});

test.each(['sms_reply_alerted', 'sms_reply_covered', 'sms_reply_read', 'sms_reply_suppressed', 'sms_reply_ai_answered'])('recovery rechecks terminal %s under its lease', async marker => {
  row.metadata[marker] = true;
  expect(await dispatch({ recovery: true })).toBe(false);
  expect(triggerNotification).not.toHaveBeenCalled();
});
test('a message covered by a recent receipt is stamped terminal before its claim is released', async () => {
  priorReceipt = { id: 'prior-delivered-receipt' };
  expect(await dispatch()).toBe(true);
  expect(triggerNotification).not.toHaveBeenCalled();
  expect(row.metadata.sms_reply_covered).toBe(true);
  expect(row.metadata.sms_reply_alerted).toBeUndefined();
  const stampIndex = mutations.findIndex(m => m.table === 'sms_log' && m.patch && JSON.parse(m.patch.metadata.bindings[0]).sms_reply_covered);
  const releaseIndex = mutations.findIndex(m => m.table === 'sms_reply_alert_claims' && m.deleted);
  expect(stampIndex).toBeGreaterThanOrEqual(0);
  expect(releaseIndex).toBeGreaterThan(stampIndex);
  // Once the covering receipt ages out, recovery still treats this message as settled.
  priorReceipt = null;
  expect(await dispatch({ recovery: true })).toBe(false);
  expect(triggerNotification).not.toHaveBeenCalled();
});
const stamps = key => mutations.filter(m => m.table === 'sms_log' && m.patch && JSON.parse(m.patch.metadata.bindings[0])[key]);
test.each([['error', 2], ['missing row', 1]])('unrecorded coverage (%s) is not reported handled and keeps recovery able to retry', async (failure, attempts) => {
  priorReceipt = { id: 'prior-delivered-receipt' };
  stampFailure = { marker: 'sms_reply_covered', mode: failure };
  expect(await dispatch()).toBe(false);
  expect(triggerNotification).not.toHaveBeenCalled();
  expect(row.metadata.sms_reply_eligible).toBe(true);
  expect(stamps('sms_reply_covered')).toHaveLength(attempts);
  expect(row.metadata.sms_reply_covered).toBeUndefined();
  expect(mutations.some(m => m.table === 'sms_reply_alert_claims' && m.deleted)).toBe(true);
});
test('losing the claim to a confirmed receipt stamps coverage and reports handled', async () => {
  claimHeld = true;
  priorReceipt = { id: 'prior-delivered-receipt' };
  expect(await dispatch()).toBe(true);
  expect(triggerNotification).not.toHaveBeenCalled();
  expect(row.metadata.sms_reply_covered).toBe(true);
  expect(mutations.some(m => m.table === 'sms_reply_alert_claims')).toBe(false);
  priorReceipt = null; claimHeld = false;
  expect(await dispatch({ recovery: true })).toBe(false);
  expect(triggerNotification).not.toHaveBeenCalled();
});
test('losing the claim to an in-progress lease leaves the message eligible for recovery', async () => {
  claimHeld = true;
  expect(await dispatch()).toBe(true);
  expect(triggerNotification).not.toHaveBeenCalled();
  expect(row.metadata).toEqual({ sms_reply_eligible: true });
  claimHeld = false;
  expect(await dispatch({ recovery: true })).toBe(true);
  expect(triggerNotification).toHaveBeenCalledTimes(1);
});
test('suppression is terminal only once its marker is recorded', async () => {
  triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: null, suppressed: true });
  stampFailure = { marker: 'sms_reply_suppressed', mode: 'error' };
  expect(await dispatch()).toBe(false);
  expect(triggerNotification).toHaveBeenCalledTimes(1);
  expect(stamps('sms_reply_suppressed')).toHaveLength(2);
  expect(row.metadata.sms_reply_suppressed).toBeUndefined();
  expect(mutations.some(m => m.table === 'sms_reply_alert_claims' && m.deleted)).toBe(true);
});
test.each([['error', 2], ['missing row', 1]])('an unrecorded eligibility marker (%s) is reported unhandled before any claim or delivery', async (failure, attempts) => {
  stampFailure = { marker: 'sms_reply_eligible', mode: failure };
  expect(await dispatch()).toBe(false);
  expect(stamps('sms_reply_eligible')).toHaveLength(attempts);
  expect(triggerNotification).not.toHaveBeenCalled();
  expect(db.raw).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO sms_reply_alert_claims'), expect.anything());
  expect(mutations.some(m => m.table === 'sms_reply_alert_claims')).toBe(false);
});
test('a message read before its bell is stamped terminal; an unrecorded read marker is not handled', async () => {
  reads = [true];
  expect(await dispatch()).toBe(true);
  expect(triggerNotification).not.toHaveBeenCalled();
  expect(row.metadata.sms_reply_read).toBe(true);
  expect(mutations.some(m => m.table === 'sms_reply_alert_claims' && m.deleted)).toBe(true);
  expect(await dispatch({ recovery: true })).toBe(false);
  mutations.length = 0; reads = [true]; row.metadata = { sms_reply_eligible: true };
  stampFailure = { marker: 'sms_reply_read', mode: 'error' };
  expect(await dispatch()).toBe(false);
  expect(stamps('sms_reply_read')).toHaveLength(2);
});
test('the sender lease is renewed through a slow push fan-out and confirmed under the renewed token', async () => {
  jest.useFakeTimers();
  try {
    const LEASE_MS = 2 * 60 * 1000;
    triggerNotification.mockImplementationOnce(() => new Promise(resolve => {
      setTimeout(() => resolve({ bellWritten: true, push: { sent: 20 } }), LEASE_MS + 5000);
    }));
    const pending = dispatch();
    await jest.advanceTimersByTimeAsync(LEASE_MS + 6000);
    expect(await pending).toBe(true);
    const claimWrites = mutations.filter(m => m.table === 'sms_reply_alert_claims' && m.patch);
    const renewals = claimWrites.slice(0, -1);
    const confirm = claimWrites[claimWrites.length - 1];
    expect(renewals.length).toBeGreaterThanOrEqual(2);
    renewals.forEach((renewal, index) => {
      if (index > 0) expect(renewal.filter.expires_at.getTime()).toBe(renewals[index - 1].patch.expires_at.getTime());
    });
    expect(confirm.filter.expires_at.getTime()).toBe(renewals[renewals.length - 1].patch.expires_at.getTime());
    expect(confirm.patch.expires_at.getTime()).toBeGreaterThan(renewals[renewals.length - 1].patch.expires_at.getTime());
  } finally { jest.useRealTimers(); }
});
test('recovery waits for live AI work', async () => {
  row.metadata.sms_reply_processing_until = new Date(Date.now() + 60000).toISOString();
  expect(await dispatch({ recovery: true })).toBe(false);
  expect(triggerNotification).not.toHaveBeenCalled();
});
test('a read before delivery sends nothing; a read during delivery invokes reconciliation', async () => {
  reads = [true];
  expect(await dispatch()).toBe(true);
  expect(triggerNotification).not.toHaveBeenCalled();
  reads = [false, true];
  await dispatch();
  expect(afterRead).toHaveBeenCalledWith({ From: input.From, MessageSid: input.MessageSid });
});
test('unknown delivery requires the consumer read-reconciliation hook', async () => {
  await expect(delivery.ringSmsReplyBell({ ...input, customer: null })).rejects.toThrow('requires read reconciliation');
  expect(triggerNotification).not.toHaveBeenCalled();
});
test('failed claims have no ownership token; stale owners mutate only their own lease', async () => {
  db.raw.mockImplementationOnce(() => { throw new Error('Claim unavailable'); });
  const claim = await delivery.claimUnknownSenderAlertWindow(input.From);
  expect(claim).toEqual({ claimed: true, token: null });
  await delivery.confirmUnknownSenderAlertWindow(input.From, null);
  await delivery.releaseUnknownSenderAlertClaim(input.From, null);
  expect(mutations).toHaveLength(0);
  const token = new Date();
  await delivery.confirmUnknownSenderAlertWindow(input.From, token);
  await delivery.releaseUnknownSenderAlertClaim(input.From, token);
  expect(mutations.map(m => m.filter)).toEqual([{ phone: input.From, expires_at: token }, { phone: input.From, expires_at: token }]);
});

// One bell row per conversation (owner 2026-10-01): a known sender's texts share
// one keyed row that notifyAdmin rewrites, instead of one row per text.
describe('known-sender thread bell', () => {
  const customer = { id: 'cust-1', first_name: 'Dana', last_name: 'Example' };
  const ring = (MessageSid = 'SM-2', message = 'Second text') => delivery.ringSmsReplyBell({ customer, From: input.From, MessageSid, message });
  const lastCall = () => triggerNotification.mock.calls.at(-1);
  const openRow = (over = {}) => ({ read_at: null, done_at: null, metadata: { payload: { twilioSid: 'SM-1', textCount: 1 }, dedupeKey: 'sms-thread:cust-1' }, ...over });

  test('a text to a technician\'s own line rings the office only: tech-line.js already told the technician', async () => {
    await ring();
    expect(lastCall()[2].techLine).toBeUndefined();
    await delivery.ringSmsReplyBell({ customer, From: input.From, MessageSid: 'SM-3', message: 'Hi', techLine: '+19415550188' });
    expect(lastCall()[2]).toMatchObject({ techLine: '+19415550188' });
  });

  test('one piece of a card number sent in parts is marked as billing; any other text is not', async () => {
    const texts = require('../services/tech-visit-texts');
    const piece = jest.spyOn(texts, 'isPieceOfNumber').mockResolvedValue(true);
    try {
      await ring('SM-4', '4242');
      expect(piece).toHaveBeenCalledWith(expect.anything(), { from: input.From, body: '4242', messageSid: 'SM-4' });
      expect(lastCall()[1].billing).toBe(true);
    } finally { piece.mockRestore(); }
    await ring();
    expect(lastCall()[1].billing).toBe(false);
  });

  test('keys the row on the customer and asks for an in-place refresh that bumps it, deciding the count under the lock', async () => {
    await ring();
    const [key, payload, options] = lastCall();
    expect(key).toBe('sms_reply');
    expect(options).toMatchObject({ dedupeKey: 'sms-thread:cust-1', refreshOnDedupe: true, bumpOnRefresh: true });
    expect(typeof options.refreshPayload).toBe('function');
    expect(payload).toMatchObject({ threadId: 'cust-1', twilioSid: 'SM-2', message: 'Second text', textCount: 1, receivedAtMs: expect.any(Number) });
  });

  test('a lead CALL / TEXT choice rides in the payload of THAT text only', async () => {
    await ring();
    expect(lastCall()[1].leadPreference).toBeUndefined();
    await delivery.ringSmsReplyBell({ customer, From: input.From, MessageSid: 'SM-9', message: 'Call', leadPreference: 'call' });
    expect(lastCall()[1]).toMatchObject({ leadPreference: 'call', threadId: 'cust-1', twilioSid: 'SM-9' });
    // The refresh never copies a choice forward: it returns only the count.
    const row = { read_at: null, done_at: null, metadata: { payload: { twilioSid: 'SM-1', textCount: 1, receivedAtMs: 0, leadPreference: 'text' } } };
    expect((await lastCall()[2].refreshPayload(row, row.metadata.payload)).payload).toEqual({ textCount: 2 });
  });

  // refreshPayload runs inside notifyAdmin's keyed lock on the row as it stands.
  const decide = async (row, sid = 'SM-3', at = 3000) => {
    await ring(sid);
    return lastCall()[2].refreshPayload(row, row.metadata.payload);
  };
  const rowAt = (over = {}, payload = {}) => ({ read_at: null, done_at: null, metadata: { payload: { twilioSid: 'SM-2', textCount: 2, receivedAtMs: 0, ...payload } }, ...over });

  test('a newer text on a still-open row counts one more and takes over the row', async () => {
    expect(await decide(rowAt())).toEqual({ payload: { textCount: 3 }, keepContent: false });
  });

  test('an OLDER text (it lost the lock race) only moves the count; the row keeps the newer text', async () => {
    expect(await decide(rowAt({}, { receivedAtMs: Date.now() + 60000 }))).toEqual({ payload: { textCount: 3 }, keepContent: true });
  });

  test.each([['read', { read_at: new Date() }], ['done', { done_at: new Date() }]])('a text after the row was %s starts the count over and takes over the row', async (_n, over) => {
    expect(await decide(rowAt(over, { textCount: 4, receivedAtMs: Date.now() + 60000 }))).toEqual({ payload: { textCount: 1 } });
  });

  test('a replay of the text already on the row does not count it twice', async () => {
    expect(await decide(rowAt({}, { twilioSid: 'SM-3', textCount: 2 }))).toEqual({ payload: { textCount: 2 } });
  });

  test('a loud reaction preserves an open unread customer message instead of overwriting its preview', async () => {
    await delivery.ringSmsReplyBell({
      customer, From: input.From, MessageSid: 'SM-react-1',
      message: '\u200b\u2753\u200b to \u201cDoes 9am work?\u201d', isReaction: true,
    });
    const [, payload, options] = lastCall();
    expect(payload).toMatchObject({
      isReaction: true,
      message: 'Questioned \u201cDoes 9am work?\u201d',
    });
    // Open unread row holding a real customer text -> keepContent: true preserves body/buttons
    // while tracking latestInboundSid and keeping the max observedAt across out-of-order reactions.
    const unreadReal = rowAt({}, { twilioSid: 'SM-real', textCount: 1, receivedAtMs: 0 });
    expect(await options.refreshPayload(unreadReal, unreadReal.metadata.payload, { observedAt: '2099-01-01T00:00:00.000Z' })).toEqual({
      payload: { textCount: 2, latestInboundSid: 'SM-react-1', latestInboundAtMs: expect.any(Number) },
      keepContent: true,
      metadata: { observedAt: '2099-01-01T00:00:00.000Z' },
    });
    // Duplicate retry of a reaction that previously preserved a real customer text keeps the real text preview.
    const retriedReactionRow = rowAt({}, { twilioSid: 'SM-real', latestInboundSid: 'SM-react-1', textCount: 2, receivedAtMs: 0 });
    expect(await options.refreshPayload(retriedReactionRow, retriedReactionRow.metadata.payload)).toEqual({
      payload: { textCount: 2 }, keepContent: true,
    });
    // Pre-deploy standing reaction without isReaction flag -> still recognized as a reaction.
    const predeployReaction = rowAt({ body: 'Disliked \u201cSee you Tuesday\u201d' }, { twilioSid: 'SM-old-react', textCount: 1, receivedAtMs: 0, message: 'Disliked \u201cSee you Tuesday\u201d' });
    expect(await options.refreshPayload(predeployReaction, predeployReaction.metadata.payload)).toEqual({
      payload: { textCount: 2 }, keepContent: false,
    });
    // Already read/done row -> standalone loud reaction takes over with count 1.
    const readReal = rowAt({ read_at: new Date() }, { twilioSid: 'SM-real', textCount: 2, receivedAtMs: 0 });
    expect(await options.refreshPayload(readReal, readReal.metadata.payload)).toEqual({ payload: { textCount: 1 } });
    // A subsequent real customer text overwrites a standing loud-reaction preview.
    await ring('SM-real-2', 'Yes 9am works');
    const unreadReaction = rowAt({}, { twilioSid: 'SM-react-1', textCount: 1, receivedAtMs: 0, isReaction: true });
    expect(await lastCall()[2].refreshPayload(unreadReaction, unreadReaction.metadata.payload)).toEqual({
      payload: { textCount: 2 }, keepContent: false,
    });
    // Out-of-order processing: reaction finished first with a LATER timestamp, then the earlier real
    // customer text finishes second -> real customer text STILL replaces the reaction preview
    // while retaining latestInboundSid from the newer reaction.
    const futureMs = Date.now() + 60000;
    const newerReaction = rowAt({}, { twilioSid: 'SM-react-1', textCount: 1, receivedAtMs: futureMs, isReaction: true });
    expect(await lastCall()[2].refreshPayload(newerReaction, newerReaction.metadata.payload)).toEqual({
      payload: { textCount: 2, latestInboundSid: 'SM-react-1', latestInboundAtMs: futureMs }, keepContent: false,
    });
    // A delayed real text arriving after a real text + newer reaction keeps the newer reaction's latestInboundSid.
    const textPlusNewerReaction = rowAt({}, { twilioSid: 'SM-real-0', latestInboundSid: 'SM-react-9', latestInboundAtMs: futureMs, textCount: 2, receivedAtMs: 0 });
    expect(await lastCall()[2].refreshPayload(textPlusNewerReaction, textPlusNewerReaction.metadata.payload)).toEqual({
      payload: { textCount: 3, latestInboundSid: 'SM-react-9', latestInboundAtMs: futureMs }, keepContent: false,
    });
    // Same-millisecond tie-breaker: SID ordering keeps latestInboundSid consistent with isOlderMessage.
    await delivery.ringSmsReplyBell({
      customer, From: input.From, MessageSid: 'SM-aaa',
      message: 'Questioned "Are you coming?"', isReaction: true,
    });
    const tieMs = lastCall()[1].receivedAtMs;
    const sameMsHigherSid = rowAt({}, { twilioSid: 'SM-zzz', textCount: 1, receivedAtMs: tieMs });
    expect(await lastCall()[2].refreshPayload(sameMsHigherSid, sameMsHigherSid.metadata.payload)).toEqual({
      payload: { textCount: 2 }, keepContent: true,
    });
    const sameMsLowerSid = rowAt({}, { twilioSid: 'SM-000', textCount: 1, receivedAtMs: tieMs });
    expect(await lastCall()[2].refreshPayload(sameMsLowerSid, sameMsLowerSid.metadata.payload)).toEqual({
      payload: { textCount: 2, latestInboundSid: 'SM-aaa', latestInboundAtMs: tieMs }, keepContent: true,
    });
  });

  test('formatLoudReactionPreview rewrites emoji-led tapbacks into plain English and leaves prose alone', () => {
    expect(delivery.formatLoudReactionPreview('\u200b\u2753\u200b to \u201cDoes 9am work?\u201d')).toBe('Questioned \u201cDoes 9am work?\u201d');
    expect(delivery.formatLoudReactionPreview('\u2753\u200bto \u201cStill coming?\u201d')).toBe('Questioned \u201cStill coming?\u201d');
    expect(delivery.formatLoudReactionPreview('\u2753to \u201cStill coming?\u201d')).toBe('Questioned \u201cStill coming?\u201d');
    expect(delivery.formatLoudReactionPreview('Reacted \u2753 to "Can we come at 10?"')).toBe('Questioned "Can we come at 10?"');
    expect(delivery.formatLoudReactionPreview('\uD83D\uDC4E to \u201cYour balance is due\u201d')).toBe('Disliked \u201cYour balance is due\u201d');
    expect(delivery.formatLoudReactionPreview('\uD83D\uDC4D to \u201cReply YES to confirm\u201d')).toBe('Liked \u201cReply YES to confirm\u201d');
    expect(delivery.formatLoudReactionPreview('\uD83D\uDEA8 to \u201cAll done\u201d')).toBe('Flagged \u201cAll done\u201d');
    expect(delivery.formatLoudReactionPreview('\uD83E\uDD14 to \u201cSee you Thursday\u201d')).toBe('Reacted to \u201cSee you Thursday\u201d');
    expect(delivery.formatLoudReactionPreview('Disliked \u201cWe will treat inside\u201d')).toBe('Disliked \u201cWe will treat inside\u201d');
    expect(delivery.formatLoudReactionPreview('Want to "confirm Thursday"')).toBe('Want to "confirm Thursday"');
  });

  test('an unknown sender keeps one bell per message and never refreshes', async () => {
    await dispatch();
    const [, payload, options] = lastCall();
    expect(options.dedupeKey).toBe(`sms-reply:${input.MessageSid}`);
    expect(options.refreshOnDedupe).toBeUndefined();
    expect(payload.textCount).toBeUndefined();
  });
});

// One bell row per unknown sender on a website or van-wrap line (owner screenshot 2026-11-04: two texts from one
// number rang two rows): the keyed, refreshed thread row a known sender's texts get, keyed on a hash of the number.
describe('tracking-line unknown-sender thread bell', () => {
  const ringTracking = (From = input.From, MessageSid = 'SM-t1') => delivery.ringTrackingLineTextBell({
    From, MessageSid, source: 'wavespestcontrol.com', message: 'Do you treat roaches?',
  });

  test('rings the new_lead bell keyed per sender, never the number in the clear, and refreshed in place', async () => {
    await ringTracking();
    const [key, payload, options] = triggerNotification.mock.calls.at(-1);
    expect(key).toBe('new_lead');
    expect(payload).toMatchObject({
      name: null, twilioSid: 'SM-t1', phone: input.From, message: 'Do you treat roaches?', source: 'wavespestcontrol.com',
      textCount: 1, receivedAtMs: expect.any(Number), link: '/admin/communications?message=SM-t1',
    });
    expect(options).toMatchObject({ refreshOnDedupe: true, bumpOnRefresh: true });
    expect(options.dedupeKey).toMatch(/^sms-tracking-thread:[0-9a-f]{32}$/);
    expect(options.dedupeKey).not.toContain('2025550101');
    // The known thread's count rules, decided under notifyAdmin's lock: a newer text on the open row counts one more.
    const open = { read_at: null, done_at: null, metadata: { payload: { twilioSid: 'SM-t0', textCount: 1, receivedAtMs: 0 } } };
    expect(await options.refreshPayload(open, open.metadata.payload)).toEqual({ payload: { textCount: 2 }, keepContent: false });
    // A redelivery of the text already on the row (a webhook retry) keeps the count.
    const shown = { read_at: null, done_at: null, metadata: { payload: { twilioSid: 'SM-t1', textCount: 2, receivedAtMs: 0 } } };
    expect(await options.refreshPayload(shown, shown.metadata.payload)).toEqual({ payload: { textCount: 2 } });
  });

  test('the name on file for the number rides on the row (owner 2026-11-04); a failed lookup rings without it', async () => {
    const { nameOnFileForPhone } = require('../services/admin-alert-names');
    nameOnFileForPhone.mockResolvedValueOnce('Jane Fixture');
    await ringTracking();
    expect(nameOnFileForPhone).toHaveBeenCalledWith(db, input.From);
    expect(triggerNotification.mock.calls.at(-1)[1].name).toBe('Jane Fixture');
    nameOnFileForPhone.mockRejectedValueOnce(new Error('lookup failed'));
    await ringTracking();
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    expect(triggerNotification.mock.calls.at(-1)[1].name).toBeNull();
  });

  test('a later text from the same number keys the same row; another number keys its own', async () => {
    await ringTracking(input.From, 'SM-t1');
    await ringTracking(input.From, 'SM-t2');
    await ringTracking('+19415550000', 'SM-t3');
    // The key never merges two senders: two senders with no digits each key their own row, and a text with no
    // sender keys on itself.
    await ringTracking('WAVES', 'SM-t4');
    await ringTracking('OTHER', 'SM-t5');
    await ringTracking('', 'SM-t6');
    await ringTracking('', 'SM-t7');
    const keys = triggerNotification.mock.calls.map((call) => call[2].dedupeKey);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(new Set(keys.slice(2)).size).toBe(5);
  });
});

// Owner 2026-11-04, "ring new": an unknown sender's text to a location or Google profile line
// rings the same one-row-per-sender thread bell as a tracking line. True only when the ring landed.
describe('unknown-sender text to an office line', () => {
  const numbers = require('../config/twilio-numbers');
  const parrish = { ...numbers.locations.parrish, type: 'location' };
  const gbp = { ...numbers.gbpTracking.sarasota, type: 'gbp_tracking' };
  const base = { numberConfig: parrish, To: parrish.number, ...input, message: 'Do you do termite inspections?', mediaCount: 0 };
  const ring = (args = {}) => delivery.ringUnknownOfficeText({ ...base, ...args });
  test('rings the tracking-line row with the line in plain words, for a location line and a Google profile line', async () => {
    expect(await ring()).toBe(true);
    const [key, payload, options] = triggerNotification.mock.calls.at(-1);
    expect(key).toBe('new_lead');
    expect(payload).toMatchObject({ source: 'the Parrish (Pest) line', twilioSid: input.MessageSid, phone: input.From, message: 'Do you do termite inspections?' });
    expect(options).toMatchObject({ refreshOnDedupe: true, bumpOnRefresh: true });
    expect(options.dedupeKey).toMatch(/^sms-tracking-thread:[0-9a-f]{32}$/);
    expect(await ring({ numberConfig: gbp, To: gbp.number, MessageSid: 'SM-gbp' })).toBe(true);
    expect(triggerNotification.mock.calls.at(-1)[1].source).toBe('the Sarasota Google profile line');
    // The same sender keys the same row on both lines, and a second text refreshes it.
    expect(triggerNotification.mock.calls.at(-1)[2].dedupeKey).toBe(options.dedupeKey);
  });

  test('passes displayNameOverride through for household SMS attribution without mutating customer', async () => {
    expect(await ring({ MessageSid: 'SM-hh-1', displayNameOverride: 'Jordan Rivera (Alex Rivera)' })).toBe(true);
    expect(triggerNotification.mock.calls.at(-1)[1].name).toBe('Jordan Rivera (Alex Rivera)');

    // Direct website/van tracking-line entry point AND office-line ringUnknownOfficeText forward toPhone.
    const hhLink = require('../services/sms-household-link');
    const spy = jest.spyOn(hhLink, 'resolveOrAutoLinkHouseholdForInbound')
      .mockResolvedValueOnce({ displayLabel: 'Jordan Rivera (Alex Rivera)' })
      .mockResolvedValueOnce({ displayLabel: 'Jordan Rivera (Alex Rivera)' });
    try {
      await delivery.ringTrackingLineTextBell({ From: '+19415550142', To: parrish.number, MessageSid: 'SM-hh-track', source: 'the website line', message: 'Checking schedule' });
      expect(triggerNotification.mock.calls.at(-1)[1].name).toBe('Jordan Rivera (Alex Rivera)');
      expect(spy).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ toPhone: parrish.number }));
      await ring({ MessageSid: 'SM-hh-office' });
      expect(spy).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ toPhone: parrish.number }));
    } finally {
      spy.mockRestore();
    }
  });

  test('a photo with no words rings; no words and no photo does not', async () => {
    expect(await ring({ message: '', mediaCount: 1 })).toBe(true);
    triggerNotification.mockClear();
    expect(await ring({ message: '', mediaCount: 0 })).toBe(false);
    expect(triggerNotification).not.toHaveBeenCalled();
  });

  test('rings by default for paid-ad tracking lines (Google Ads, Facebook Ads, and future paid sources)', async () => {
    const gads = { ...numbers.paidTracking.googleAdsPest, type: numbers.paidTracking.googleAdsPest.source };
    const fb = { ...numbers.paidTracking.facebookAdsPest, type: numbers.paidTracking.facebookAdsPest.source };
    const futurePaid = { number: '+19415550199', label: 'Google LSA — Pest', type: 'google_lsa' };
    expect(await ring({ numberConfig: gads, To: gads.number, MessageSid: 'SM-gads' })).toBe(true);
    expect(triggerNotification.mock.calls.at(-1)[1].source).toBe('the Google Ads — Pest line');
    expect(await ring({ numberConfig: fb, To: fb.number, MessageSid: 'SM-fb' })).toBe(true);
    expect(triggerNotification.mock.calls.at(-1)[1].source).toBe('the Facebook Ads — Pest line');
    expect(await ring({ numberConfig: futurePaid, To: futurePaid.number, MessageSid: 'SM-lsa' })).toBe(true);
    expect(triggerNotification.mock.calls.at(-1)[1].source).toBe('the Google LSA — Pest line');
  });

  test.each([
    ['a customer on file', { customer: { id: 'c-1' } }],
    ['a staff sender', { staffSender: true }],
    ['a reaction', { smsReaction: true }],
    ['a courtesy closer', { courtesyOnly: true }],
    ['the AI assistant line', { isAiNumber: true, numberConfig: { ...numbers.tollFree, type: 'location' }, To: numbers.tollFree.number }],
    ['a tech line', { numberConfig: { ...numbers.fieldTech[0], type: 'location' }, To: numbers.fieldTech[0].number }],
    ['the tech voice line', { numberConfig: { number: '+19415550198', label: 'Waves Tech voice line', type: 'tech_voice' }, To: '+19415550198' }],
    ['an internal alert type', { numberConfig: { number: '+19415550197', label: 'Internal Alerts', type: 'internal_alert' }, To: '+19415550197' }],
    ['an unassigned type', { numberConfig: { number: '+19415550196', label: 'Spare', type: 'unassigned' }, To: '+19415550196' }],
    ['a customer_chat type', { numberConfig: { number: '+19415550195', label: 'Customer Chat', type: 'customer_chat' }, To: '+19415550195' }],
    ['a website tracking line', { numberConfig: { ...numbers.domainTracking[0], type: 'domain_tracking' } }],
    ['a van tracking line', { numberConfig: { ...numbers.tracking.vanWrap, type: 'van_tracking' } }],
  ])('does not ring for %s', async (_name, args) => {
    expect(await ring(args)).toBe(false);
    expect(triggerNotification).not.toHaveBeenCalled();
  });

  test('does not ring for the internal alert line', async () => {
    const spy = jest.spyOn(numbers, 'internalAlertLine').mockReturnValue({ number: parrish.number });
    try {
      expect(await ring()).toBe(false);
      expect(triggerNotification).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  test('false when the ring did not land, or threw, so the caller keeps the quiet row', async () => {
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: { sent: 0 } });
    expect(await ring()).toBe(false);
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: null, error: 'x' });
    expect(await ring()).toBe(false);
    triggerNotification.mockRejectedValueOnce(new Error('boom'));
    expect(await ring()).toBe(false);
    // A push alone counts as landed, as for a known customer's bell.
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: { sent: 2 } });
    expect(await ring()).toBe(true);
  });
});
