'use strict';

/**
 * Ask Waves on a service report: one answer for every service of the stop (GATE_ONE_REPORT_PER_STOP), or for the one
 * report. Each service is answered from its own report by the same rules, screens and daily ceiling as before; no
 * service's facts are mixed into another's answer.
 */
const { routeServiceReportQuestion } = require('./report-assistant');
const reportAsk = require('./report-ask-ai');

// What a customer calls each service line: picks the report for a question no fixed rule covers.
const LINE_WORDS = {
  pest: /\b(pests?|ants?|roach(es)?|spiders?|bugs?)\b/i,
  lawn: /\b(lawn|grass|turf|weeds?|sedge|sod|mow(ing|ed)?)\b/i,
  mosquito: /\bmosquito(e?s)?\b/i,
  termite: /\b(termites?|bait stations?)\b/i,
  tree_shrub: /\b(trees?|shrubs?|palms?|hedges?|ornamentals?)\b/i,
};

// One report's fixed-rule answer to a question, with what the AI answer needs.
function ruleAnswer({ name, service, data }, question) {
  // The Q&A answer and the report hero must never disagree about the next
  // visit — reuse the builder's service-line-matched nextAppointment (the
  // old standalone query here was any-line and included stale rows).
  const nextAppointment = data.nextAppointment
    ? {
      service_type: data.nextAppointment.serviceType,
      scheduled_date: data.nextAppointment.scheduledDate,
      window_start: data.nextAppointment.windowStart,
    }
    : null;
  // AW-03: answers are built from data.applications[].product, the same
  // approved/frozen product facts buildServiceReportV1ResponseData already
  // resolved for the report display (report-data.js's
  // attachApprovedReportProductFacts) — never a second, ungated live
  // products_catalog lookup.
  // A question the rules leave generic that reads as re-entry or a future
  // visit gets that topic's own rule answer, gate on or off (reroutedTopic;
  // the router keeps its own topics' precedence).
  const routed = routeServiceReportQuestion({ question, data, nextAppointment, rerouteTopic: reportAsk.reroutedTopic(question) });
  return { name, service, data, nextAppointment, routed };
}

// A question with a rule of its own (re-entry, watering, products) is answered for every service, also when it names one:
// "Can my dog go on the grass?" must not leave out the pest spray. Any other goes to the service it names, or the opened one.
function askedReports(reports, question) {
  const answers = reports.map((report) => ruleAnswer(report, question));
  const covered = answers.filter(({ routed }) => !['unrouted', 'summary'].includes(routed.topic));
  if (covered.length) return covered;
  return [answers.find(({ data }) => LINE_WORDS[data.serviceLine]?.test(question)) || answers[0]];
}

// GATE_REPORT_ASK_AI (dark): Claude Sonnet 5.5 writes the answer from the
// report's own facts (report-ask-ai.js), on pest, lawn and tree & shrub
// reports only (any other line, a typed or companion report, or a question
// whose required lines include technician-typed text keeps the rule
// answer: ruleAnswerReason). The recorded instructions the fixed-rule
// answer states (watering holds and tasks, pet precautions with their
// waits) ride along as requiredLines and must appear in the AI answer
// word for word. Any miss (model failure, ~8 s timeout, an empty,
// rejected or required-line-dropping answer) keeps the fixed-rule answer,
// so the reply shape and the recorded event are the same either way.
// Off = the fixed-rule answer alone, no model call.
async function finalAnswer({ service, data, nextAppointment, routed }, question, budgetFor) {
  if (require('../../config/feature-gates').reportAskAiLive?.() !== true) return routed.answer;
  // Daily paid-call ceiling per report and per IP (Codex P1s #5964 r74,
  // r83): past it, the fixed-rule answer stands.
  const ai = await reportAsk.answerReportQuestionWithAI({
    question, data, nextAppointment, requiredLines: routed.requiredLines, topic: routed.topic,
  }, { takeBudget: () => budgetFor(service) });
  return ai ? ai.answer : routed.answer;
}

/** { topic, answer } for the customer. `reports`: [{ name, service, data }], the opened one first. */
async function answerStopQuestion(reports, question, budgetFor) {
  const asked = askedReports(reports, question);
  const { topic } = asked[0].routed;
  // A question that reports a symptom or an exposure gets the fixed Poison
  // Control / 911 answer on every report and with the gate off too: the
  // fixed-rule answers have no medical handling. No model call.
  const urgent = reports.map(({ data }) => reportAsk.medicalExposureAnswer(question, data)).find(Boolean);
  const answers = urgent ? [] : await Promise.all(asked.map((one) => finalAnswer(one, question, budgetFor)));
  const same = answers.every((answer) => answer === answers[0]);
  const answer = same ? answers[0] : answers.map((one, i) => `${asked[i].name}: ${one}`).join('\n');
  // A question that mentions spray and a person, pet or body part gets the
  // fixed Poison Control line before the answer (owner 2026-10-05, #6016).
  // (null on a symptom question, which already got the full answer).
  return { topic, answer: [reportAsk.exposureSafetyLine(question), urgent || answer].filter(Boolean).join(' ') };
}

module.exports = { answerStopQuestion };
