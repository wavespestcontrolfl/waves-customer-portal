'use strict';

/**
 * Card #3 (owner 2026-12-19 "ok do your picks", Fable 5.2 advised):
 *   - Shared live credit-card surcharge (derived from stripe-pricing.CONFIGURED_COST_BPS)
 *     and saved-card + Zelle payment policy across all 4 AI channels
 *     (SMS, Email, Voice, Portal Chat).
 *   - Strict SMS send-time verification: verbatim live copy only, recomputed live
 *     on every send so unsetting ZELLE_RECIPIENT or paraphrasing/drifting card fees
 *     blocks send fail-closed; auto-send still holds for Agent Review.
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => jest.fn());

const { CONFIGURED_COST_BPS } = require('../services/stripe-pricing');
const {
  COMPANY_FACTS,
  LIVE_PAYMENT_POLICY_HEADER,
  creditCardSurchargePercentText,
  livePaymentPolicyLines,
  renderLivePaymentPolicySection,
  renderCompanyFactsSection,
  hasExactCompanyFacts,
  hasExactLabelFacts,
  exactBankFactsSection,
} = require('../services/sms-company-facts');
const { buildFactsBlock, buildSystemPromptWithProfile, hasBannedCustomerCopy } = require('../services/sms-shadow-drafter');
const { validateRichSmsDraft } = require('../services/sms-rich-drafter');
const {
  agentDecisionSendBlockReason,
  billingFingerprintForSend,
  amountsProviderPreSendCheck,
} = require('../services/agent-decision-send-checks');
const { requiredFactMarkers, forbiddenFactMarkers, itemCompatibleWith } = require('../services/sms-sealed-eval');
const paymentStatus = require('../services/payment-status-contract');
const { paymentStatusVerdict, outgoingAmountsStale, bodyNeedsPaymentRecheck } = require('../services/sms-amount-recheck');
const { SYSTEM_PROMPT, buildBasePrompt } = require('../services/voice-agent/relay-conversation');
const { __test: emailTest } = require('../services/email/email-actions');
const assistant = require('../services/ai-assistant/assistant');

const SAVED_ZELLE = process.env.ZELLE_RECIPIENT;
const SAVED_REAL_ANSWERS = process.env.GATE_SMS_REAL_ANSWERS;

afterEach(() => {
  if (SAVED_ZELLE === undefined) delete process.env.ZELLE_RECIPIENT;
  else process.env.ZELLE_RECIPIENT = SAVED_ZELLE;
  if (SAVED_REAL_ANSWERS === undefined) delete process.env.GATE_SMS_REAL_ANSWERS;
  else process.env.GATE_SMS_REAL_ANSWERS = SAVED_REAL_ANSWERS;
});

describe('live payment policy helper (sms-company-facts.js)', () => {
  test('derives credit-card surcharge rate from stripe-pricing.CONFIGURED_COST_BPS', () => {
    const expectedPct = String(Number((CONFIGURED_COST_BPS / 100).toFixed(2)));
    expect(creditCardSurchargePercentText()).toBe(expectedPct);
    const lines = livePaymentPolicyLines({ env: {} });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`up to ${expectedPct}%`);
    expect(lines[0]).toContain('One-time Apple Pay and Google Pay payments on the payment page, debit cards, prepaid cards, bank transfers (ACH), checks, and cash have no added fee.');
    expect(lines[0]).not.toMatch(/\bLink\b/);
    expect(lines[0]).not.toMatch(/\bZelle\b/i);
  });

  test('includes Zelle fee-free wording and saved-card + Zelle policy ONLY when ZELLE_RECIPIENT is configured', () => {
    const withZelle = livePaymentPolicyLines({ env: { ZELLE_RECIPIENT: 'pay@wavespestcontrol.com' } });
    expect(withZelle).toHaveLength(2);
    expect(withZelle[0]).toContain('bank transfers (ACH), Zelle, checks, and cash have no added fee.');
    expect(withZelle[1]).toBe(
      'Paying by Zelle with a card on file: If you have a card on file and would rather pay by Zelle, tell us and our team will turn off automatic card charges and send an invoice instead.',
    );
    // Passes compliance copy screen and leaks no email/phone contact
    const section = renderLivePaymentPolicySection({ env: { ZELLE_RECIPIENT: 'pay@wavespestcontrol.com' } });
    expect(hasBannedCustomerCopy(section)).toBe(false);
    expect(section).not.toMatch(/@|\d{3}[-.\s]\d{4}/);
    // Static COMPANY_FACTS remains 38 lines and byte-identical regardless of env
    expect(COMPANY_FACTS).toHaveLength(38);
    expect(renderCompanyFactsSection()).not.toContain(LIVE_PAYMENT_POLICY_HEADER);
  });
});

describe('all 4 AI channels carry live payment policy without breaking existing anchors', () => {
  const ctx = { summary: 'Test customer', upcomingServices: [{ type: 'Quarterly Pest', date: '2026-06-19', window: '8-10am' }] };
  const NOW = new Date('2026-06-10T15:00:00Z');

  test('SMS (sms-shadow-drafter): gate-off omits section; gate-on includes live policy outside static tail & bank anchor', () => {
    delete process.env.GATE_SMS_REAL_ANSWERS;
    process.env.ZELLE_RECIPIENT = 'pay@wavespestcontrol.com';
    const offBlock = buildFactsBlock(ctx, { now: NOW });
    expect(offBlock).not.toContain(LIVE_PAYMENT_POLICY_HEADER);

    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const bankFacts = [{ id: '1', text: 'We service boat docks in Manatee County.', sha: 'abc' }];
    const onWithZelle = buildFactsBlock(ctx, { now: NOW, bankFacts });
    expect(onWithZelle).toContain(LIVE_PAYMENT_POLICY_HEADER);
    expect(onWithZelle).toContain('Paying by Zelle with a card on file:');
    expect(hasExactCompanyFacts(onWithZelle)).toBe(true);
    expect(hasExactLabelFacts(onWithZelle)).toBe(true);
    expect(exactBankFactsSection(onWithZelle)).toContain('We service boat docks in Manatee County.');
    const { system } = buildSystemPromptWithProfile();
    expect(system).toContain('copy the matching sentence from PAYMENT POLICY word for word');
    expect(system).toContain('invoice-specific Zelle eligibility and contacts still come ONLY from BILLING');

    delete process.env.ZELLE_RECIPIENT;
    const onWithoutZelle = buildFactsBlock(ctx, { now: NOW, bankFacts });
    expect(onWithoutZelle).toContain(LIVE_PAYMENT_POLICY_HEADER);
    expect(onWithoutZelle).not.toContain('Paying by Zelle with a card on file:');
    expect(onWithoutZelle).not.toContain('Zelle,');
  });

  test('Email (email-actions): paymentPolicySystemEntry reads ZELLE_RECIPIENT live', () => {
    delete process.env.ZELLE_RECIPIENT;
    const noZelle = emailTest.paymentPolicySystemEntry();
    expect(noZelle).toContain(LIVE_PAYMENT_POLICY_HEADER);
    expect(noZelle).toContain('up to 2.9%');
    expect(noZelle).not.toContain('Paying by Zelle with a card on file:');

    process.env.ZELLE_RECIPIENT = 'pay@wavespestcontrol.com';
    const withZelle = emailTest.paymentPolicySystemEntry();
    expect(withZelle).toContain('Paying by Zelle with a card on file:');
    expect(withZelle).toContain('Use only the lines that answer what the customer asked.');
  });

  test('Voice (relay-conversation): base prompt includes live policy and updates dynamically with ZELLE_RECIPIENT', () => {
    delete process.env.ZELLE_RECIPIENT;
    const baseNoZelle = buildBasePrompt(false);
    expect(baseNoZelle).toBe(SYSTEM_PROMPT);
    expect(baseNoZelle).toContain(LIVE_PAYMENT_POLICY_HEADER);
    expect(baseNoZelle).toContain('up to 2.9%');
    expect(baseNoZelle).not.toContain('Paying by Zelle with a card on file:');

    process.env.ZELLE_RECIPIENT = 'pay@wavespestcontrol.com';
    const baseWithZelle = buildBasePrompt(false);
    const contextWithZelle = buildBasePrompt(true);
    expect(baseWithZelle).toContain('Paying by Zelle with a card on file:');
    expect(contextWithZelle).toContain('Paying by Zelle with a card on file:');
  });

  test('Portal Chat (assistant.js): portalPrompt includes live policy and cache-keys on ZELLE_RECIPIENT', () => {
    delete process.env.ZELLE_RECIPIENT;
    const withoutZelle = assistant.portalPrompt({ payments: true, reservice: false, emailChange: true, open: false });
    expect(withoutZelle).toContain(LIVE_PAYMENT_POLICY_HEADER);
    expect(withoutZelle).toContain('up to 2.9%');
    expect(withoutZelle).not.toContain('Paying by Zelle with a card on file:');

    process.env.ZELLE_RECIPIENT = 'pay@wavespestcontrol.com';
    const withZelle = assistant.portalPrompt({ payments: true, reservice: false, emailChange: true, open: false });
    expect(withZelle).toContain('Paying by Zelle with a card on file:');
    expect(withZelle).not.toBe(withoutZelle);
  });
});

describe('strict SMS send-time verification (payment-status-contract + sms-amount-recheck)', () => {
  test('bodyNeedsPaymentRecheck triggers on card-surcharge, percentage fee wording, and bare percentages', () => {
    expect(bodyNeedsPaymentRecheck('Credit cards carry a surcharge of up to 2.9%.')).toBe(true);
    expect(bodyNeedsPaymentRecheck('We charge a 3.5% credit card fee.')).toBe(true);
    expect(bodyNeedsPaymentRecheck('3.5%')).toBe(true);
    expect(bodyNeedsPaymentRecheck('Credit cards add 5%.')).toBe(true);
    expect(bodyNeedsPaymentRecheck('See you Tuesday morning!')).toBe(false);
  });

  test('exact live card-fee sentence passes for fee questions; paraphrased or drifted claims fail closed', async () => {
    delete process.env.ZELLE_RECIPIENT;
    const [cardFeeLine] = livePaymentPolicyLines();
    const cardFeeBody = cardFeeLine.replace(/^Card fees:\s+/, '');

    expect(paymentStatus.checkPaymentStatusReply({
      reply: cardFeeBody,
      sentences: [],
      inboundText: 'Do you charge a credit card fee?',
    }).ok).toBe(true);

    const verdictOk = await paymentStatusVerdict({
      customerId: 'cust-1',
      body: cardFeeBody,
      snapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
      inboundMessage: 'Do you charge a credit card fee?',
      autoSend: false,
    });
    expect(verdictOk.reason).toBeNull();

    // Exact live card-fee sentence followed by an approved portal reminder still passes
    expect(paymentStatus.checkPaymentStatusReply({
      reply: `${cardFeeBody} Visit portal.wavespestcontrol.com.`,
      sentences: [],
      inboundText: 'Do you charge a credit card fee?',
    }).ok).toBe(true);
    const verdictPortalOk = await paymentStatusVerdict({
      customerId: 'cust-1',
      body: `${cardFeeBody} Visit portal.wavespestcontrol.com.`,
      snapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
      inboundMessage: 'Do you charge a credit card fee?',
      autoSend: false,
    });
    expect(verdictPortalOk.reason).toBeNull();

    // Auto-send ALWAYS holds policy answers for Agent Review
    const verdictAuto = await paymentStatusVerdict({
      customerId: 'cust-1',
      body: cardFeeBody,
      snapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
      inboundMessage: 'Do you charge a credit card fee?',
      autoSend: true,
    });
    expect(verdictAuto.reason).toBe('payment_status_unauthorized');
    expect(paymentStatus.autoSendScopeBlock({
      reply: cardFeeBody,
      inboundText: 'Do you charge a credit card fee?',
      snapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
    })).toBe('payment_status_not_auto_sendable');

    // Bare percentage against wording outside CARD_FEE_QUESTION_RE must fail closed in BOTH modes
    expect(paymentStatus.checkPaymentStatusReply({
      reply: '3.5%',
      sentences: [],
      inboundText: 'How much extra do you charge for using a credit card?',
    }).ok).toBe(false);
    expect(paymentStatus.autoSendScopeBlock({
      reply: '3.5%',
      inboundText: 'How much extra do you charge for using a credit card?',
      snapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
    })).toBe('payment_status_not_auto_sendable');
    const barePctAuto = await paymentStatusVerdict({
      customerId: 'cust-1',
      body: '3.5%',
      snapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
      inboundMessage: 'How much extra do you charge for using a credit card?',
      autoSend: true,
    });
    expect(barePctAuto.reason).toBe('payment_status_unauthorized');

    // Paraphrases / wrong rates / bare percentages fail closed for BOTH staff send and auto-send
    for (const badReply of [
      '3.5%',
      'Credit cards add 5%.',
      'Credit cards have a 2.9% fee.',
      'We charge a 3.5% credit card surcharge.',
      'Debit cards have no added fee.',
      'There is a 3% processing fee for credit cards.',
    ]) {
      const check = paymentStatus.checkPaymentStatusReply({
        reply: badReply,
        sentences: [],
        inboundText: 'Do you charge a credit card fee?',
      });
      expect(check.ok).toBe(false);
      const autoVerdict = await paymentStatusVerdict({
        customerId: 'cust-1',
        body: badReply,
        snapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
        inboundMessage: 'Do you charge a credit card fee?',
        autoSend: true,
      });
      expect(autoVerdict.reason).toBe('payment_status_unauthorized');
    }
  });

  test('saved-card + Zelle policy passes ONLY while ZELLE_RECIPIENT is live and inbound asks about paying by Zelle', async () => {
    process.env.ZELLE_RECIPIENT = 'pay@wavespestcontrol.com';
    const [cardFeeWithZelle, zelleCardLine] = livePaymentPolicyLines();
    const zelleBody = zelleCardLine.replace(/^Paying by Zelle with a card on file:\s+/, '');
    const cardFeeWithZelleBody = cardFeeWithZelle.replace(/^Card fees:\s+/, '');

    // Live ZELLE_RECIPIENT + matching inbound -> passes staff send
    const okZelle = await outgoingAmountsStale({
      customerId: 'cust-1',
      body: zelleBody,
      promptVersion: 'house_voice_v12_real_answers117n',
      inboundMessage: 'I have a card on file — can I pay by Zelle instead to avoid the fee?',
      paymentStatusSnapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
      humanEditedBody: false,
    });
    expect(okZelle).toEqual({ stale: false });

    const okCardFeeWithZelle = await outgoingAmountsStale({
      customerId: 'cust-1',
      body: cardFeeWithZelleBody,
      promptVersion: 'house_voice_v12_real_answers117n',
      inboundMessage: 'Is there a fee to use a credit card?',
      paymentStatusSnapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
      humanEditedBody: false,
    });
    expect(okCardFeeWithZelle).toEqual({ stale: false });

    // Status questions and invoice-specific Zelle asks MUST NOT accept the saved-card Zelle policy sentence
    for (const statusQ of [
      'Did you get my Zelle?',
      'Did my Zelle work?',
      'Did you get my Zelle for invoice 123?',
      'Was my Zelle received instead of charging my card?',
      'Can I pay invoice WPC-2026-0123 by Zelle instead of my card?',
    ]) {
      const statusInbound = await outgoingAmountsStale({
        customerId: 'cust-1',
        body: zelleBody,
        promptVersion: 'house_voice_v12_real_answers125o',
        inboundMessage: statusQ,
        paymentStatusSnapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
        humanEditedBody: false,
      });
      expect(statusInbound).toEqual({ stale: true, reason: 'payment_status_unauthorized' });
    }

    // Lead-only Agent Review decision (customer_id: null) can send exact live policy end-to-end:
    // amountsBlock approves, billingFingerprintForSend + amountsProviderPreSendCheck skip customer
    // fingerprinting (no BILLING_CHANGED_AT_BOUNDARY rejection), and scheduled rich-lead
    // outgoingAmountsStale approves while ZELLE_RECIPIENT is live (and fails closed once unset).
    const leadDecisionZelle = {
      id: 'dec-lead-zelle',
      customer_id: null,
      prompt_version: 'sms_rich_lead_draft_v1',
      suggested_message: zelleBody,
      inbound_message: 'Can I pay by Zelle instead of my card on file?',
      input_snapshot: { sms: { body: 'Can I pay by Zelle instead of my card on file?' } },
    };
    expect(await agentDecisionSendBlockReason({ decision: leadDecisionZelle, outgoingBody: zelleBody })).toBeNull();
    expect(await billingFingerprintForSend({ decision: leadDecisionZelle, outgoingBody: zelleBody })).toBeUndefined();
    expect(amountsProviderPreSendCheck({ decision: leadDecisionZelle, getBody: () => zelleBody })).toBeUndefined();
    expect(await outgoingAmountsStale({
      customerId: null,
      body: zelleBody,
      promptVersion: 'sms_rich_lead_draft_v1',
      inboundMessage: 'Can I pay by Zelle instead of my card on file?',
      humanEditedBody: false,
    })).toEqual({ stale: false });

    const leadDecisionCardFee = {
      id: 'dec-lead-fee',
      customer_id: null,
      prompt_version: 'sms_rich_lead_draft_v1',
      suggested_message: cardFeeWithZelleBody,
      inbound_message: 'Do you charge a credit card fee?',
      input_snapshot: { sms: { body: 'Do you charge a credit card fee?' } },
    };
    expect(await agentDecisionSendBlockReason({ decision: leadDecisionCardFee, outgoingBody: cardFeeWithZelleBody })).toBeNull();
    expect(await billingFingerprintForSend({ decision: leadDecisionCardFee, outgoingBody: cardFeeWithZelleBody })).toBeUndefined();
    expect(amountsProviderPreSendCheck({ decision: leadDecisionCardFee, getBody: () => cardFeeWithZelleBody })).toBeUndefined();

    delete process.env.ZELLE_RECIPIENT;
    expect(await agentDecisionSendBlockReason({ decision: leadDecisionZelle, outgoingBody: zelleBody }))
      .toContain('amount_recheck_no_customer');
    expect(await outgoingAmountsStale({
      customerId: null,
      body: zelleBody,
      promptVersion: 'sms_rich_lead_draft_v1',
      inboundMessage: 'Can I pay by Zelle instead of my card on file?',
      humanEditedBody: false,
    })).toEqual({ stale: true, reason: 'zelle_claim_unverifiable' });
    process.env.ZELLE_RECIPIENT = 'pay@wavespestcontrol.com';

    // Written-out percentage claims and "charge extra for credit cards?" inbound phrasing
    expect(paymentStatus.checkPaymentStatusReply({
      reply: cardFeeWithZelleBody,
      sentences: [],
      inboundText: 'Do you charge extra for credit cards?',
    }).ok).toBe(true);
    for (const spelledBad of [
      'We add three percent for credit cards.',
      'We charge two point nine percent for credit cards.',
      'There is a two and a half percent fee.',
    ]) {
      expect(paymentStatus.checkPaymentStatusReply({
        reply: spelledBad,
        sentences: [],
        inboundText: 'Do you charge extra for credit cards?',
      }).ok).toBe(false);
    }

    // Fee-free methods sentence mentioning Zelle must NOT bypass invoice-specific Zelle eligibility
    const feeFreeSentence = cardFeeWithZelleBody.split(/(?<=\.)\s+/).find((s) => /have no added fee\.$/.test(s));
    expect(feeFreeSentence).toContain('Zelle');
    expect(paymentStatus.checkPaymentStatusReply({
      reply: feeFreeSentence,
      sentences: [],
      inboundText: 'How do I pay?',
    }).ok).toBe(true);
    expect(paymentStatus.checkPaymentStatusReply({
      reply: feeFreeSentence,
      sentences: [],
      inboundText: 'How do I pay invoice WPC-2026-0123?',
    }).ok).toBe(false);
    expect(paymentStatus.checkPaymentStatusReply({
      reply: cardFeeWithZelleBody,
      sentences: [],
      inboundText: 'How do I pay invoice WPC-2026-0123?',
    }).ok).toBe(false);

    // Generic service-fee questions ("Is there an additional fee for ants?") must NOT trigger card-fee rules
    expect(paymentStatus.checkPaymentStatusReply({
      reply: cardFeeWithZelleBody,
      sentences: [],
      inboundText: 'Is there an additional fee for ants?',
    }).ok).toBe(false);
    expect(paymentStatus.checkPaymentStatusReply({
      reply: 'Let me check with the office and get right back to you.',
      sentences: [],
      inboundText: 'Is there an additional fee for ants?',
    }).ok).toBe(true);

    // P0: Exact Zelle policy followed by ANY residual digits/phone/email (even spaced "941. 555. 0199")
    // MUST fail Agent Review & keep provider boundary armed
    for (const poisonedZelleBody of [
      `${zelleBody} Send it to 941-555-0199.`,
      `${zelleBody} 941. 555. 0199`,
    ]) {
      const poisonedLeadDecision = {
        id: 'dec-lead-poisoned',
        customer_id: null,
        prompt_version: 'sms_rich_lead_draft_v1',
        suggested_message: poisonedZelleBody,
        inbound_message: 'Can I pay by Zelle instead of my card on file?',
        input_snapshot: { sms: { body: 'Can I pay by Zelle instead of my card on file?' } },
      };
      expect(await agentDecisionSendBlockReason({ decision: poisonedLeadDecision, outgoingBody: poisonedZelleBody }))
        .toContain('amount_recheck_no_customer');
      expect(amountsProviderPreSendCheck({ decision: poisonedLeadDecision, getBody: () => poisonedZelleBody })).toBeDefined();
    }

    // P1: Pre-v12 autonomous send (autoSend: true) must NOT inherit the human-reviewed policy exemption
    expect(await outgoingAmountsStale({
      customerId: 'cust-1',
      body: zelleBody,
      promptVersion: 'house_voice_v11_legacy',
      inboundMessage: 'Can I pay by Zelle instead of my card on file?',
      humanEditedBody: false,
      autoSend: true,
    })).toEqual({ stale: true, reason: 'zelle_claim_unverifiable' });

    // P1: Non-v12 (rich-lead) drafts claiming bogus card fees fail on BOTH immediate and scheduled send paths
    const badRichFee = 'Credit cards have a 5% fee.';
    const badRichDecision = {
      id: 'dec-lead-bad-fee',
      customer_id: 'cust-1',
      prompt_version: 'sms_rich_lead_draft_v1',
      suggested_message: badRichFee,
      inbound_message: 'How do I pay?',
      input_snapshot: { sms: { body: 'How do I pay?' } },
    };
    expect(await outgoingAmountsStale({
      customerId: 'cust-1',
      body: badRichFee,
      promptVersion: 'sms_rich_lead_draft_v1',
      inboundMessage: 'How do I pay?',
      humanEditedBody: false,
    })).toEqual({ stale: true, reason: 'card_fee_claim_unverifiable' });
    expect(await agentDecisionSendBlockReason({ decision: badRichDecision, outgoingBody: badRichFee }))
      .toContain('card_fee_claim_unverifiable');

    // P1: Existing-invoice Zelle questions (singular, plural, or indirect like "I just got an invoice.")
    // MUST NOT accept general Zelle policy
    for (const existingBillQ of [
      'Can I pay my open invoice by Zelle instead of my card?',
      'Can I use Zelle for my current bill?',
      'How do I pay my unpaid invoices?',
      'I just got an invoice. Can I pay by Zelle?',
    ]) {
      expect(paymentStatus.checkPaymentStatusReply({
        reply: zelleBody,
        sentences: [],
        inboundText: existingBillQ,
      }).ok).toBe(false);
      expect(paymentStatus.checkPaymentStatusReply({
        reply: feeFreeSentence,
        sentences: [],
        inboundText: existingBillQ,
      }).ok).toBe(false);
    }

    // P1: Percentage-free bogus card-fee assertions fail closed regardless of inbound wording
    for (const noPctBad of [
      'Credit cards are free.',
      'Debit cards cost extra.',
      'No fee for credit cards.',
      'We do not add a fee for credit cards.',
      'Debit cards have a fee.',
    ]) {
      expect(paymentStatus.checkPaymentStatusReply({
        reply: noPctBad,
        sentences: [],
        inboundText: 'How do I pay?',
      }).ok).toBe(false);
    }

    // Rich SMS validation (validateRichSmsDraft) accepts exact live fee & Zelle policy copies
    // and rejects paraphrases / stale Zelle env
    const richBaseCtx = {
      factsBlock: renderLivePaymentPolicySection(),
      paymentSentences: [],
      estimates: [],
      activeLine: { number: '+19412975749' },
    };
    expect(validateRichSmsDraft(cardFeeWithZelleBody, {
      ...richBaseCtx,
      inboundText: 'Do you charge a credit card fee?',
      fullInboundTexts: ['Do you charge a credit card fee?'],
    }).ok).toBe(true);
    expect(validateRichSmsDraft(zelleBody, {
      ...richBaseCtx,
      inboundText: 'Can I pay by Zelle instead of my card on file?',
      fullInboundTexts: ['Can I pay by Zelle instead of my card on file?'],
    }).ok).toBe(true);
    expect(validateRichSmsDraft('Credit cards add 5%.', {
      ...richBaseCtx,
      inboundText: 'Do you charge a credit card fee?',
      fullInboundTexts: ['Do you charge a credit card fee?'],
    }).violations).toContain('ungrounded_dollar_amount');

    // Removing ZELLE_RECIPIENT before send immediately blocks BOTH stale Zelle drafts
    delete process.env.ZELLE_RECIPIENT;
    const staleZellePolicy = await outgoingAmountsStale({
      customerId: 'cust-1',
      body: zelleBody,
      promptVersion: 'house_voice_v12_real_answers117n',
      inboundMessage: 'I have a card on file — can I pay by Zelle instead?',
      paymentStatusSnapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
      humanEditedBody: false,
    });
    expect(staleZellePolicy).toEqual({ stale: true, reason: 'payment_status_unauthorized' });

    const staleCardFeeWithZelle = await outgoingAmountsStale({
      customerId: 'cust-1',
      body: cardFeeWithZelleBody,
      promptVersion: 'house_voice_v12_real_answers117n',
      inboundMessage: 'Is there a fee to use a credit card?',
      paymentStatusSnapshot: { customer_id: 'cust-1', sentences: [], scoped: true },
      humanEditedBody: false,
    });
    expect(staleCardFeeWithZelle).toEqual({ stale: true, reason: 'payment_status_unauthorized' });
  });

  test('sealed-eval contract distinguishes 125o..128o (PAYMENT POLICY) from prior 117n..120n blocks', () => {
    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const ctx = { summary: 'Test customer', upcomingServices: [{ type: 'Quarterly Pest', date: '2026-06-19', window: '8-10am' }] };
    const block = buildFactsBlock(ctx, { now: new Date('2026-06-10T15:00:00Z') });
    expect(requiredFactMarkers('house_voice_v12_real_answers125o')).toContain(LIVE_PAYMENT_POLICY_HEADER);
    expect(forbiddenFactMarkers('house_voice_v12_real_answers117n')).toContain(LIVE_PAYMENT_POLICY_HEADER);
    expect(itemCompatibleWith(block, 'house_voice_v12_real_answers125o')).toBe(true);
    expect(itemCompatibleWith(block, 'house_voice_v12_real_answers117n')).toBe(false);
  });
});
