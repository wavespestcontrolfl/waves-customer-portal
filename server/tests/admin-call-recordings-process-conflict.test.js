// A blocked processing claim is not a completed run. The route maps the
// processor's { skipped, reason: 'already_processing' } result to HTTP 409 so
// no client can render it as success — on 2026-08-31 the owner's manual
// Process tap during a wedged claim got a 200 and a success toast while the
// call sat unprocessed for 18 minutes. Other skip reasons completed real work
// (e.g. a rejected transcription) and must stay 200.
jest.mock('../models/db', () => jest.fn());
jest.mock('../config', () => ({ twilio: { accountSid: 'AC_test', authToken: 'auth_test' } }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/call-recording-processor', () => ({ processRecording: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'tech-1'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));

const express = require('express');
const CallRecordingProcessor = require('../services/call-recording-processor');
const router = require('../routes/admin-call-recordings');

function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/call-recordings', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return fn(baseUrl).finally(() => new Promise((r) => server.close(r)));
}

const SID = 'CA' + '0'.repeat(32);

describe('POST /process/:callSid skip semantics', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a blocked claim returns 409 with the explanation, never a bare 200', async () => {
    CallRecordingProcessor.processRecording.mockResolvedValue({
      success: false, skipped: true, reason: 'already_processing',
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/call-recordings/process/${SID}`, { method: 'POST' });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.skipped).toBe(true);
      expect(body.reason).toBe('already_processing');
      expect(body.error).toMatch(/still working this call/i);
    });
  });

  test('a skip that completed real work stays 200', async () => {
    CallRecordingProcessor.processRecording.mockResolvedValue({
      success: true, skipped: true, reason: 'transcription_rejected_implausible',
    });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/call-recordings/process/${SID}`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect((await res.json()).reason).toBe('transcription_rejected_implausible');
    });
  });

  test('a successful run stays 200 and passes through', async () => {
    CallRecordingProcessor.processRecording.mockResolvedValue({ success: true, extracted: { first_name: 'Test' } });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/call-recordings/process/${SID}?force=true`, { method: 'POST' });
      expect(res.status).toBe(200);
      // force implies operator: a reprocess is a human asking too.
      expect(CallRecordingProcessor.processRecording).toHaveBeenCalledWith(SID, { force: true, operator: true });
    });
  });
});

// A settled skip COMPLETED work — the bulk counters must not report it as
// nothing done, which would prompt a needless reprocess of a call that was
// correctly classified. An ownership loss is the opposite: it finished
// NOTHING and must never land in `processed`.
// The retry window differs by caller: a forced run takes over 3 quiet
// minutes after a claim stops beating, an unforced one waits 10. Telling
// every operator the long number cost about seven minutes on a hot call.
// `force` means "re-run a finished call" and carries extraction policy of its
// own; `operator` means "a human pressed the button" and selects the short
// quiet window. Conflating them made a manual FIRST run behave like a
// historical reprocess.
// A pass that loses its claim must not write through a DELEGATED module
// either: the scorer awaits a provider for minutes and then inserts a
// non-idempotent row of its own.
describe('the CSR scorer refuses to persist after ownership moves', () => {
  const source = require('fs').readFileSync(require.resolve('../services/csr/csr-coach'), 'utf8');

  test('the ownership check sits immediately before the score insert', () => {
    const insertAt = source.indexOf("db('csr_call_scores').insert(");
    expect(insertAt).toBeGreaterThan(-1);
    const preceding = source.slice(Math.max(0, insertAt - 400), insertAt);
    expect(preceding).toContain('stillOwnsClaim');
    expect(preceding).toContain("reason: 'ownership_lost'");
  });

  test('the processor hands its claim check to the scorer', () => {
    const processor = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const callAt = processor.indexOf('CSRCoach.scoreCallIfApplicable({');
    expect(callAt).toBeGreaterThan(-1);
    expect(processor.slice(callAt, callAt + 900)).toContain('stillOwnsClaim');
  });
});

// The 15-point rubric is a SALES rubric — it only describes an inbound
// new_lead call. Applying it to every transcribed call scored billing
// questions, service calls, and vendor calls as botched sales pitches
// (2026-09-23 audit). The applicability decision plus scoring itself are
// OWNED by csr-coach.js's `scoreCallIfApplicable` (moved there 2026-09-24,
// codex r1 P2b — the processor function this diff rewrites was already over
// the repo's structural-complexity threshold, so a new if/else it owned was
// itself a P2, AGENTS.md L409-413). These pin that the PROCESSOR makes ONE
// call and owns no applicability branch of its own, and that it wires the
// "v2 drives routing" (enforce mode) test correctly (codex r1 P2a — a shadow
// misclassification must not cost a genuine lead its score, since the flag
// contract at call-recording-processor.js ~64-71 says shadow mode restores
// the full legacy V1 drive).
describe('the CSR sales-rubric applicability gate lives in csr-coach.js, not the processor', () => {
  const processorSource = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
  const coachSource = require('fs').readFileSync(require.resolve('../services/csr/csr-coach'), 'utf8');

  test('the processor calls scoreCallIfApplicable exactly once and never calls the applicability check or scoreCall directly', () => {
    const csrSection = processorSource.slice(
      processorSource.indexOf('Step 8: CSR Coach scoring'),
      processorSource.indexOf('newsletterCandidate && v2EmailBlocked'),
    );
    expect(csrSection).toContain('CSRCoach.scoreCallIfApplicable({');
    expect(csrSection).not.toContain('CSRCoach.csrScoringApplies(');
    expect(csrSection).not.toContain('CSRCoach.scoreCall(');
    // The only decision left in the processor is consuming the abandon
    // signal — no applicability branch of its own.
    expect(csrSection).toContain('if (csrOutcome?.abandon)');
  });

  test('the processor wires direction from isOutboundCall and v2Promoted from the enforce-mode test used elsewhere in the file', () => {
    const callAt = processorSource.indexOf('CSRCoach.scoreCallIfApplicable({');
    const closeAt = processorSource.indexOf('});', callAt);
    const call = processorSource.slice(callAt, closeAt);
    expect(call).toContain('isOutboundCall(call)');
    expect(call).toContain('v2Result?.extraction || null');
    expect(call).toContain("v2Result?.status || null");
    expect(call).toContain('CALL_EXTRACTION_V2_DRIVES_ROUTING && CALL_EXTRACTION_V2_ENABLED');
  });

  test('scoreCallIfApplicable in csr-coach.js checks applicability before scoring and skips with no insert', () => {
    const fnAt = coachSource.indexOf('async scoreCallIfApplicable(');
    const fnEnd = coachSource.indexOf('\n  }\n', fnAt);
    const fn = coachSource.slice(fnAt, fnEnd);
    const gateAt = fn.indexOf('csrScoringApplies({');
    const scoreAt = fn.indexOf('this.scoreCall({');
    expect(gateAt).toBeGreaterThan(-1);
    expect(scoreAt).toBeGreaterThan(gateAt);
    const skipBranch = fn.slice(0, fn.indexOf('this.scoreCall('));
    expect(skipBranch).toMatch(/logger\.info\(`\[call-proc\] CSR scoring skipped/);
    expect(skipBranch).not.toContain("db('csr_call_scores')");
  });
});

// Functional coverage of the same rule, at the pure-function level: shadow
// mode (v2 not driving routing) must preserve legacy scoring even when v2
// misclassifies a genuine lead; promoted mode (v2 driving routing) is the
// only mode where a non-new_lead call_nature is allowed to suppress scoring.
describe('csrScoringApplies — shadow vs promoted (codex r1 P2a)', () => {
  const { csrScoringApplies } = require('../services/csr/csr-coach');

  test('shadow mode (v2Promoted false/omitted): a billing_question misclassification still scores', () => {
    expect(csrScoringApplies({ direction: 'inbound', callNature: 'billing_question', v2Valid: true, v2Promoted: false })).toBe(true);
    expect(csrScoringApplies({ direction: 'inbound', callNature: 'billing_question', v2Valid: true })).toBe(true);
  });

  test('promoted mode (v2Promoted true): a billing_question call is refused — no row written', () => {
    expect(csrScoringApplies({ direction: 'inbound', callNature: 'billing_question', v2Valid: true, v2Promoted: true })).toBe(false);
  });

  test('promoted mode: a new_lead call still qualifies — scoreCall still runs', () => {
    expect(csrScoringApplies({ direction: 'inbound', callNature: 'new_lead', v2Valid: true, v2Promoted: true })).toBe(true);
  });

  test('shadow mode: a new_lead call still qualifies too', () => {
    expect(csrScoringApplies({ direction: 'inbound', callNature: 'new_lead', v2Valid: true, v2Promoted: false })).toBe(true);
  });

  test('outbound is refused regardless of promotion', () => {
    expect(csrScoringApplies({ direction: 'outbound', callNature: 'new_lead', v2Valid: true, v2Promoted: true })).toBe(false);
    expect(csrScoringApplies({ direction: 'outbound', callNature: 'new_lead', v2Valid: true, v2Promoted: false })).toBe(false);
  });
});

describe('operator intent is distinct from force', () => {
  test('operator shortens the quiet window WITHOUT taking the force branch', () => {
    // The force branch omits the extraction_failed cap and backoff, so an
    // operator click routed through it could re-enter this side-effect-heavy
    // pipeline over and over.
    const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(source).toContain('if (!opts.force) {');
    expect(source).not.toContain('if (!(opts.force || opts.operator)) {');
    // operator only picks the window inside the non-force predicate.
    expect(source).toMatch(/opts\.operator \? FORCE_CLAIM_QUIET_MINUTES : LEGACY_CLAIM_QUIET_MINUTES/);
  });

  beforeEach(() => jest.clearAllMocks());

  test('a plain operator click does not set force', async () => {
    CallRecordingProcessor.processRecording.mockResolvedValue({ success: true });
    await withServer(async (base) => {
      await fetch(`${base}/admin/call-recordings/process/${SID}?operator=true`, { method: 'POST' });
    });
    expect(CallRecordingProcessor.processRecording)
      .toHaveBeenCalledWith(SID, { force: false, operator: true });
  });

  test('an unattended run is neither', async () => {
    CallRecordingProcessor.processRecording.mockResolvedValue({ success: true });
    await withServer(async (base) => {
      await fetch(`${base}/admin/call-recordings/process/${SID}`, { method: 'POST' });
    });
    expect(CallRecordingProcessor.processRecording)
      .toHaveBeenCalledWith(SID, { force: false, operator: false });
  });
});

describe('the 409 names the retry window that actually applies', () => {
  beforeEach(() => jest.clearAllMocks());

  // retryAfterMinutes null = the processor sent no window at all.
  const conflictFor = (query, retryAfterMinutes = 3) => {
    CallRecordingProcessor.processRecording.mockResolvedValue({
      success: false,
      skipped: true,
      reason: 'already_processing',
      ...(retryAfterMinutes === null ? {} : { retryAfterMinutes }),
    });
    return withServer(async (base) => {
      const res = await fetch(`${base}/admin/call-recordings/process/${SID}${query}`, { method: 'POST' });
      expect(res.status).toBe(409);
      return (await res.json()).error;
    });
  };

  test('a forced run is told 3 minutes', async () => {
    expect(await conflictFor('?force=true')).toMatch(/about 3 minutes/);
  });

  test('an unforced run is told 10', async () => {
    expect(await conflictFor('', 10)).toMatch(/about 10 minutes/);
  });

  test('a forced run blocked behind a NON-beating claim is told the long window', async () => {
    // A legacy row, or a pod mid-rolling-deploy, keeps the conservative
    // window whatever the caller asked for — promising 3 sent the operator
    // back into a conflict for several more minutes.
    expect(await conflictFor('?force=true', 10)).toMatch(/about 10 minutes/);
  });

  test('a body with no window falls back to the conservative one', async () => {
    expect(await conflictFor('?force=true', null)).toMatch(/about 10 minutes/);
  });
});

describe('processAllPending counters', () => {
  const { summarizeBatch } = jest.requireActual('../services/call-recording-processor')._test;

  test('a classified voicemail is processed; a blocked claim and an ownership loss are not', () => {
    const result = summarizeBatch([
      { success: true },
      { success: true, skipped: true, reason: 'voicemail' },
      { success: false, skipped: true, reason: 'already_processing' },
      { success: false, skipped: true, reason: 'terminal_write_ownership_lost' },
      { success: false, error: 'provider timeout' },
    ]);
    expect(result).toEqual({ processed: 2, skipped: 2, failed: 1, attempted: 5 });
  });

  test('an empty batch reports nothing rather than dividing by itself', () => {
    expect(summarizeBatch([])).toEqual({ processed: 0, skipped: 0, failed: 0, attempted: 0 });
  });
});

// The claim ceiling must stay ABOVE what a healthy pass can legitimately
// spend, or it reclaims a slow-but-working run out from under itself. The
// derivation mirrors the processor's own timeout map — pinned here so the two
// cannot drift apart silently.
// Fencing a write stops a stale WRITE; it does not stop a stale PASS. Between
// the transcript checkpoint and the terminal write the processor creates
// customers, mints leads, books appointments and SENDS SMS — none of which a
// token fence on a later UPDATE can take back.
describe('every side-effect boundary is gated on still owning the claim', () => {
  const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');

  test.each([
    ['Step 3: Create or update customer', 'the customer write'],
    ['Step 4b: Create lead', 'the lead write'],
    ['Step 5: If appointment detected', 'the appointment SMS'],
    ['Step 6: Enroll in the local new_lead automation', 'the automation enrollment'],
    ['Step 7b: Generate lead synopsis', 'the synopsis and scoring writes'],
    ['VoicemailLeadSms', 'the voicemail quote-link text'],
  ])('%s is preceded by an ownership check', (stepMarker, label) => {
    const at = source.indexOf(stepMarker);
    expect(at).toBeGreaterThan(-1);
    // The gate sits immediately before the step, not somewhere upstream.
    const preceding = source.slice(Math.max(0, at - 600), at);
    expect(preceding).toContain(`abandonToPeer('${label}')`);
    expect(preceding).toContain('stillOwnsClaim()');
  });

  test('abandoning reports an ownership loss, not a failure', () => {
    const helper = source.match(/const abandonToPeer = [\s\S]*?\n    \};/)[0];
    expect(helper).toContain("reason: 'terminal_write_ownership_lost'");
    expect(helper).toContain('success: false');
    expect(helper).toContain('skipped: true');
  });
});

describe('claim ceiling is derived from the provider budgets', () => {
  const { alertCeilingMinutes, providerBudgetMs } = require('../utils/claim-ceiling');
  const { PROVIDER_FETCH_TIMEOUTS_MS } = jest.requireActual('../services/call-recording-processor')._test;
  // providerBudgetMs() reads GATE_CALL_EXTRACTION_V1_FALLBACK, so every test
  // here starts gate-off, whatever the process environment holds.
  const savedV1Fallback = process.env.GATE_CALL_EXTRACTION_V1_FALLBACK;
  beforeEach(() => { delete process.env.GATE_CALL_EXTRACTION_V1_FALLBACK; });
  afterAll(() => {
    if (savedV1Fallback === undefined) delete process.env.GATE_CALL_EXTRACTION_V1_FALLBACK;
    else process.env.GATE_CALL_EXTRACTION_V1_FALLBACK = savedV1Fallback;
  });

  test('the mirrored budget counts every sequential leg at the processor timeouts', () => {
    // Primary + provider fallback + contact dictation transcriptions, two
    // labeling attempts, two V1 extraction attempts PLUS the CSR scoring,
    // lead-synopsis, contact-decoder and address-recovery legs (recovery is
    // one aggregate deadline, plus the one validation it may have in flight),
    // the download and the V2 fallback chain — the worst case a HEALTHY pass
    // can reach while holding its claim.
    // The commitments model pass is NOT counted: it runs after finalization
    // cleared the claim, so it cannot extend a held one.
    const expected = PROVIDER_FETCH_TIMEOUTS_MS.recording_download
      + (3 * PROVIDER_FETCH_TIMEOUTS_MS.transcription)
      + (2 * PROVIDER_FETCH_TIMEOUTS_MS.transcript_label)
      + (6 * PROVIDER_FETCH_TIMEOUTS_MS.extraction)
      + 30000
      + require('../services/llm/call').DEFAULT_FALLBACK_BUDGET_MS;
    expect(providerBudgetMs()).toBe(expected);
    // The commitments leg reads the same env-tunable timeout the processor
    // does, so the two cannot drift apart silently.
    expect(require('../services/call-commitments').MODEL_TIMEOUT_MS).toBe(PROVIDER_FETCH_TIMEOUTS_MS.extraction);
  });

  test('GATE_CALL_EXTRACTION_V1_FALLBACK adds one dispatcher chain for the V1 backup; off adds nothing', () => {
    const off = providerBudgetMs();
    process.env.GATE_CALL_EXTRACTION_V1_FALLBACK = 'true';
    const on = providerBudgetMs();
    expect(on - off).toBe(require('../services/llm/call').DEFAULT_FALLBACK_BUDGET_MS);
    expect(alertCeilingMinutes() * 60000).toBeGreaterThan(on);
  });

  test('the bell sits above every budgeted provider path', () => {
    expect(alertCeilingMinutes() * 60000).toBeGreaterThan(providerBudgetMs());
  });

  test('a NULL heartbeat keeps the conservative window — a rolling deploy is not a death', () => {
    // An older pod holds a healthy claim while knowing nothing about the
    // column; reading its silence as death let the new pod steal a live
    // transcription after three minutes.
    const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const predicate = source.match(/const reclaimableClaim = [^;]+;/s)[0];
    expect(predicate).toContain('CURRENT_BEAT');
    expect(predicate).toContain('LEGACY_CLAIM_QUIET_MINUTES');
  });

  test('a beat left by a PREVIOUS claim does not speak for this one', () => {
    // An old pod reclaiming a row it had processed before carries a stale
    // heartbeat; reading it as this claim's silence stole the live pass at
    // once. The COALESCE keeps a NULL start from making the row match
    // neither branch, which would be permanently unreclaimable.
    const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const beat = source.match(/const CURRENT_BEAT = [^;]+;/s)[0];
    expect(beat).toContain('processing_heartbeat_at >= COALESCE(processing_started_at, processing_heartbeat_at)');
  });

  // An unbounded call is what let a pass hang while its timer kept beating,
  // which made a wedged claim unreclaimable and drove a dozen rounds of
  // trying to size a ceiling that could steal live work. This scans the
  // processor AND the modules it awaits while holding the claim — an earlier
  // version looked only at the processor and missed the CSR coach.
  // Delegated fetches count too: the pass awaits them while holding the
  // claim, and the earlier version of this scan looked only for Anthropic
  // clients — which is how the contact decoder and address recovery stayed
  // unbounded behind a test written to prevent exactly that.
  test.each([
    ['../services/address-validation/recovery'],
  ])('%s bounds every outbound fetch', (modulePath) => {
    const source = require('fs').readFileSync(require.resolve(modulePath), 'utf8');
    const starts = [];
    for (let i = source.indexOf('await fetch('); i !== -1; i = source.indexOf('await fetch(', i + 1)) {
      starts.push(i);
    }
    expect(starts.length).toBeGreaterThan(0);
    starts.forEach((start, idx) => {
      const end = idx + 1 < starts.length ? starts[idx + 1] : source.length;
      expect(source.slice(start, end)).toContain('AbortSignal.timeout(');
    });
  });

  // csr-coach and the contact decoder ride the dispatcher; the explicit
  // timeoutMs is the shared wall-clock ceiling across both provider legs
  // (llm/call.js).
  test.each([
    ['../services/call-recording-processor', 'messages.create(', /timeout: PROVIDER_FETCH_TIMEOUTS_MS/],
    ['../services/csr/csr-coach', 'dispatchWithFallback(', /timeoutMs: CSR_SCORE_TIMEOUT_MS/],
    ['../services/contact-dictation', 'dispatchWithFallback(', /timeoutMs: DECODER_TIMEOUT_MS/],
  ])('%s bounds every provider call', (modulePath, callMarker, expectedTimeout) => {
    const source = require('fs').readFileSync(require.resolve(modulePath), 'utf8');
    const starts = [];
    for (let i = source.indexOf(callMarker); i !== -1; i = source.indexOf(callMarker, i + 1)) {
      starts.push(i);
    }
    expect(starts.length).toBeGreaterThan(0);
    starts.forEach((start, idx) => {
      const end = idx + 1 < starts.length ? starts[idx + 1] : source.length;
      expect(source.slice(start, end)).toMatch(expectedTimeout);
    });
  });

  test('nothing may reclaim a claim that is still beating', () => {
    // No ceiling, for anybody: every ceiling ultimately steals a live claim,
    // and that duplicates side effects on a customer's record.
    const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const predicate = source.match(/const reclaimableClaim = [^;]+;/s)[0];
    expect(predicate).not.toMatch(/CeilingMinutes/);
    expect(predicate).toContain('CURRENT_BEAT');
  });

  test('the customer checkpoint write is token-fenced and abandons on zero rows', () => {
    // The last ownership gate sits above the whole customer-resolution step,
    // a thousand lines and many awaits back; an unfenced UPDATE there let a
    // superseded pass overwrite the replacement's customer_id, extraction
    // and summary by call id alone (codex #3677 P1).
    const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const start = source.indexOf('let deferredNonLeadAttributionRetire = false;');
    const end = source.indexOf('const v2ExtractionForAudit', start);
    const checkpoint = source.slice(start, end);
    expect(checkpoint).toContain("const checkpointRows = await db('call_log')");
    expect(checkpoint).toContain(".where('processing_token', procToken)");
    expect(checkpoint).toContain("if (!checkpointRows) return abandonToPeer(");
  });

  test('the synopsis write is token-fenced, not check-then-write', () => {
    // A check immediately before an id-only UPDATE is still a TOCTOU window.
    const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const start = source.indexOf('const synopsisRows = await db(');
    const end = source.indexOf('updateUnifiedVoiceMessage(call, { ai_summary: synopsis })', start);
    const write = source.slice(start, end);
    expect(write).toContain(".where('processing_token', procToken)");
    expect(write).toContain('lead_synopsis: synopsis');
    expect(write).toContain("if (!synopsisRows) return abandonToPeer(");
  });

  test('the confirmation dispatch closures flag ownership loss instead of returning an abandon', () => {
    // `return abandonToPeer(...)` inside smsAttempt only leaves the closure,
    // and the helper read the truthy object as a delivered text. The
    // closures answer false and set a flag; the helper receives the same
    // predicate; the pass abandons right after the helper returns.
    const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const start = source.indexOf('const confirmationReached = await AppointmentReminders.deliverConfirmationByChannel({');
    const end = source.indexOf("if (ownershipLostInDispatch) return abandonToPeer('the appointment confirmation dispatch');", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const dispatch = source.slice(start, end);
    expect(dispatch).toContain('stillOwnsClaim: claimStillOwned,');
    expect(dispatch).not.toContain('abandonToPeer(');
    expect(dispatch).not.toMatch(/await stillOwnsClaim\(\)/);
    expect((dispatch.match(/if \(!\(await claimStillOwned\(\)\)\) return false;/g) || []).length).toBe(3);
  });

  test('an ownership loss reported by CSR scoring abandons the pass', () => {
    // scoreCall returns { skipped, reason: 'ownership_lost' } from its own
    // post-await check; reading that as "no score" and carrying on reached
    // the unfenced route-decision insert and ai_validation write. This check
    // (moved into csr-coach.js's scoreCallIfApplicable 2026-09-24, codex r1
    // P2b) now signals the abandon back to the processor as a plain return
    // value instead of calling abandonToPeer itself — the processor is the
    // only place that owns claim-abandonment, so it consumes that signal
    // with `if (csrOutcome?.abandon) return abandonToPeer(...)` (asserted in
    // 'the CSR sales-rubric applicability gate lives in csr-coach.js' above).
    const coach = require('fs').readFileSync(require.resolve('../services/csr/csr-coach'), 'utf8');
    const start = coach.indexOf('const scoreResult = await this.scoreCall({');
    const end = coach.indexOf('return { applicable: true, abandon: true };', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(coach.slice(start, end)).toMatch(/scoreResult\.reason === 'ownership_lost'/);

    const processor = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(processor).toContain("if (csrOutcome?.abandon) return abandonToPeer('finalization after CSR scoring');");
  });

  test('the recordings list forces only rows that already finished', () => {
    // force changes extraction policy (retry cap, backoff, first-run name
    // auto-apply), so a first-run Process click must send operator alone.
    const path = require('path');
    const panel = require('fs').readFileSync(
      path.join(__dirname, '../../client/src/pages/admin/CallLogTabV2.jsx'), 'utf8',
    );
    expect(panel).toContain('const query = alreadyProcessed ? "?force=true&operator=true" : "?operator=true";');
    expect(panel).toContain('c.processing_status === "processed"');
  });

  test('the ceiling never reaches the reclaim predicates — those are heartbeat-only', () => {
    // A ceiling that lets a peer take a still-beating claim has to sit above
    // the longest legitimate pass, and the pipeline has unbounded provider
    // calls; set too low it steals live work and duplicates side effects.
    const source = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const predicate = source.match(/const reclaimableClaim = [^;]+;/s)[0];
    expect(predicate).toContain('processing_heartbeat_at');
    expect(predicate).not.toMatch(/CeilingMinutes/);
  });


});

// The legacy dispute snapshot's service intent follows the resolved
// service NAME: an inspection ask is answered only by an inspection
// booking, so settlement neither ignores the exact WDO / Waves Assessment
// appointment nor files a duplicate-booking task (codex #4666 r25 P1).
describe('legacyDisputeServiceIntent', () => {
  const { legacyDisputeServiceIntent } = jest.requireActual('../services/call-recording-processor')._test;
  test('inspection services take the inspection intent; treatments keep the treatment intent', () => {
    expect(legacyDisputeServiceIntent({ matched_service: 'WDO Inspection' })).toBe('inspection_only');
    expect(legacyDisputeServiceIntent({ matched_service: 'Waves Assessment', requested_service: 'come look at the lawn' })).toBe('inspection_only');
    expect(legacyDisputeServiceIntent({ requested_service: 'termite inspection' })).toBe('inspection_only');
    expect(legacyDisputeServiceIntent({ matched_service: 'General Pest Control', specific_service_name: 'Bi-Monthly Pest Control' })).toBe('active_infestation_treatment');
    // The resolved service decides over the caller's words (codex r37 P2).
    expect(legacyDisputeServiceIntent({ matched_service: 'Termite Treatment', requested_service: 'treatment after the inspection' })).toBe('active_infestation_treatment');
    expect(legacyDisputeServiceIntent({})).toBe('active_infestation_treatment');
    expect(legacyDisputeServiceIntent(null)).toBe('active_infestation_treatment');
  });
});
