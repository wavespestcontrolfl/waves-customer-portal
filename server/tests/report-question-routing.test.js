// AW-06 (ask-waves-audit-20260925): "Shipped report questions route to the
// wrong answers." This suite table-drives EVERY shipped prompt chip (project
// + service report) plus the four audit reproduction questions and their
// plural/inflected variants, asserting the answer CATEGORY — not just that
// the assistant returns something.
//
// Chip sources:
//   - project: shared/project-report-ask-prompts.json — imported directly by
//     this suite, by project-report-assistant.js's projectReportAskPrompts(),
//     and by client/src/components/report/ProjectReportEngage.jsx, so the
//     three can never drift apart.
//   - service: client/src/pages/ReportViewPage.jsx reportAskPrompts() returns
//     a computed list (no fixed literal to import) — every text it can
//     produce is retyped below and kept in sync with that function by hand;
//     see the "Non-lawn shipped chips" / "Lawn V2 insight chips" sections.

const { answerProjectReportQuestion } = require('../services/project-report-assistant');
const { answerServiceReportQuestion, routeServiceReportQuestion } = require('../services/service-report/report-assistant');
// AW-06: import the same shared chip list ProjectReportEngage.jsx ships and
// project-report-assistant.js whitelists — enumerating from the source
// instead of a hand-retyped list means a chip added, removed, or reworded
// here is a chip this suite is already exercising, not one an editor forgot
// to also update in the test.
const PROJECT_REPORT_ASK_PROMPTS = require('../../shared/project-report-ask-prompts.json');

describe('project report — every shipped chip answers its own category (AW-06)', () => {
  const project = {
    project_type: 'rodent_trapping',
    findings: {
      areas_treated: 'Exterior perimeter',
      products_used: 'Synthetic bait',
      findings_observed: 'Activity at the rear wall',
    },
    recommendations: 'Seal the gap at the rear wall.',
  };
  const payload = {};

  // The CATEGORY signature each intent's answer must carry, derived from the
  // chip's own wording (a "findings" chip must answer with what was found,
  // etc.) — independent of the shipped chip list so a chip added or reworded
  // in shared/project-report-ask-prompts.json is exercised here without also
  // hand-editing a parallel [question, intent, expected] table.
  const PROJECT_INTENT_SIGNATURE = {
    findings: /Activity at the rear wall/i,
    treatment: /Exterior perimeter/i,
    recommendations: /Seal the gap at the rear wall/i,
    next_visit: /Nothing further is scheduled|scheduled for/i,
  };

  test('every shipped chip has a known category signature (a new/reworded chip must be added here too)', () => {
    PROJECT_REPORT_ASK_PROMPTS.forEach((prompt) => {
      expect(PROJECT_INTENT_SIGNATURE[prompt.intent]).toBeDefined();
    });
  });

  // Every shipped chip, its bound intent (shared/project-report-ask-prompts.json
  // — the same file ProjectReportEngage.jsx and project-report-assistant.js
  // import), and the signature that proves the CATEGORY of the answer.
  test.each(PROJECT_REPORT_ASK_PROMPTS.map((prompt) => [prompt.text, prompt.intent, PROJECT_INTENT_SIGNATURE[prompt.intent]]))(
    'chip "%s" (intent=%s) answers the right category via explicit intent AND free-text', (question, intent, expected) => {
    // Chip click: server honors the explicit intent.
    expect(answerProjectReportQuestion({ question, project, payload, intent })).toMatch(expected);
    // Typed question, no intent sent (older client / free typing): the
    // improved free-text router must independently reach the same category.
    expect(answerProjectReportQuestion({ question, project, payload })).toMatch(expected);
  });

  test.each([
    'What do you recommend based on what you found?',
    'What should I do about the results?',
  ])('explicit recommendation wording outranks findings words: %s', (question) => {
    expect(answerProjectReportQuestion({ question, project, payload })).toMatch(/Seal the gap at the rear wall/i);
  });

  test('"I was wondering when you will treat again" goes to the next visit', () => {
    expect(answerProjectReportQuestion({ question: 'I was wondering when you will treat again', project, payload }))
      .toMatch(/Nothing further is scheduled|scheduled for/i);
  });

  test.each([
    'Will you treat next week?',
    'Are you applying next week?',
  ])('a future cue after the treatment verb goes to the next visit: %s', (question) => {
    expect(answerProjectReportQuestion({ question, project, payload })).toMatch(/Nothing further is scheduled|scheduled for/i);
  });

  test.each([
    ['When will you treat again?', /Nothing further is scheduled|scheduled for/i],
    ['When is the next treatment?', /Nothing further is scheduled|scheduled for/i],
    ['When was it treated?', /Exterior perimeter/i],
  ])('future treatment timing goes to the next visit, past tense to treatment: %s', (question, expected) => {
    expect(answerProjectReportQuestion({ question, project, payload })).toMatch(expected);
  });

  test('an unrecognized or missing intent falls back to free-text routing (older-client compatibility)', () => {
    expect(answerProjectReportQuestion({ question: 'What was treated?', project, payload, intent: 'not_a_real_intent' }))
      .toMatch(/Exterior perimeter/i);
    expect(answerProjectReportQuestion({ question: 'What was treated?', project, payload, intent: undefined }))
      .toMatch(/Exterior perimeter/i);
  });

  // AW-06: exact-word matching missed inflections of "treat" ("treated") and
  // a bare "next" swallowed "What should I do next?" into the visit/
  // schedule router instead of recommendations.
  test.each([
    'What was treated?',
    "What's treated?",
    'What is being treated?',
    'Was anything treated today?',
  ])('inflected treatment phrasing "%s" still answers with the recorded treatment', (question) => {
    expect(answerProjectReportQuestion({ question, project, payload })).toMatch(/Exterior perimeter/i);
  });

  test.each([
    'Do I need to be home for the next visit?',
    'When can I see you again?',
    'When are you coming back?',
  ])('typed scheduling question "%s" answers the next visit', (question) => {
    expect(answerProjectReportQuestion({ question, project, payload })).toMatch(/Nothing further is scheduled|scheduled for/i);
  });

  test.each([
    'What should I do next?',
    'What do I need to do next?',
    'Anything I should do now?',
  ])('"%s" answers with customer next steps, not the visit-scheduling fallback', (question) => {
    const answer = answerProjectReportQuestion({ question, project, payload });
    expect(answer).toMatch(/Seal the gap at the rear wall/i);
    expect(answer).not.toMatch(/Nothing further is scheduled/i);
  });

  test('a genuine next-visit question still reaches the visit answer, not recommendations', () => {
    const withVisit = {
      ...project,
      recommendations: 'Seal the gap at the rear wall.',
    };
    const answer = answerProjectReportQuestion({
      question: 'When is my next visit?',
      project: withVisit,
      payload: { upcomingAppointment: { scheduledDate: '2026-10-15' } },
    });
    expect(answer).toMatch(/next visit is scheduled for/i);
  });

  // AW-06 r1: "use" restored as a treatment cue, guarded against the
  // "use my yard again" scheduling phrasing.
  test('"What did you use?" answers with the recorded treatment', () => {
    expect(answerProjectReportQuestion({ question: 'What did you use?', project, payload }))
      .toMatch(/Synthetic bait/i);
  });

  test('"When can I use my yard again?" answers the next visit, not treatment', () => {
    const answer = answerProjectReportQuestion({ question: 'When can I use my yard again?', project, payload });
    expect(answer).toMatch(/Nothing further is scheduled|scheduled for/i);
    expect(answer).not.toMatch(/Synthetic bait/i);
  });

  // AW-06 r1: "see" restored as a findings cue, guarded against "see you
  // again" scheduling phrasing (already covered above for "When can I see
  // you again?" — reconfirmed here against the findings answer specifically).
  test('"What did you see?" answers with the recorded findings', () => {
    expect(answerProjectReportQuestion({ question: 'What did you see?', project, payload }))
      .toMatch(/Activity at the rear wall/i);
  });

  test.each([
    'Can I see what products were used?',
    'Can I see what was treated?',
  ])('a lookup "see" with a treatment noun answers the treatment, not findings: %s', (question) => {
    const answer = answerProjectReportQuestion({ question, project, payload });
    expect(answer).toMatch(/Synthetic bait/i);
    expect(answer).not.toMatch(/Activity at the rear wall/i);
  });

  test('"When can I see you again?" answers the next visit, not findings', () => {
    const answer = answerProjectReportQuestion({ question: 'When can I see you again?', project, payload });
    expect(answer).toMatch(/Nothing further is scheduled|scheduled for/i);
    expect(answer).not.toMatch(/Activity at the rear wall/i);
  });

  // AW-06 r1: bare "next" reaches the weak final scheduling branch, while
  // "What should I do next?" still hits recommendations (checked earlier).
  test.each([
    'What happens next?',
    "What's next?",
  ])('"%s" answers the next visit', (question) => {
    const answer = answerProjectReportQuestion({ question, project, payload });
    expect(answer).toMatch(/Nothing further is scheduled|scheduled for/i);
  });

  test('"What should I do next?" still answers with customer next steps, not the next-visit fallback', () => {
    const answer = answerProjectReportQuestion({ question: 'What should I do next?', project, payload });
    expect(answer).toMatch(/Seal the gap at the rear wall/i);
    expect(answer).not.toMatch(/Nothing further is scheduled/i);
  });

  // codex #4839 round-4 P2 4109926460: explicit findings/observation cues
  // outrank the treatment nouns even when the same question also names the
  // treatment ("treated"/"treating").
  test.each([
    'What did you find in the treated areas?',
    'What did you observe while treating?',
  ])('"%s" answers with the recorded findings, not just the treatment fields', (question) => {
    const answer = answerProjectReportQuestion({ question, project, payload });
    expect(answer).toMatch(/Activity at the rear wall/i);
    expect(answer).not.toMatch(/^Areas treated: Exterior perimeter/i);
  });

  // AW-06 (Answer usefulness — line breaks): this project fixture records
  // TWO matching fields for both findings and treatment (findings_observed +
  // areas_treated; areas_treated + products_used) — the answer is a list of
  // recorded facts, not one sentence, and must join them with "\n" so the
  // client can render each on its own line instead of a run-on paragraph.
  test('a multi-fact findings answer joins recorded facts with "\\n", one per line', () => {
    const answer = answerProjectReportQuestion({ question: 'What did you find?', project, payload, intent: 'findings' });
    expect(answer.split('\n')).toEqual([
      'Findings observed: Activity at the rear wall.',
      'Areas treated: Exterior perimeter.',
    ]);
  });

  test('a multi-fact treatment answer joins recorded facts with "\\n", one per line', () => {
    const answer = answerProjectReportQuestion({ question: 'What was treated?', project, payload, intent: 'treatment' });
    expect(answer.split('\n')).toEqual([
      'Areas treated: Exterior perimeter.',
      'Products used: Synthetic bait.',
    ]);
  });

  test('a single-fact answer has no "\\n" (nothing to separate)', () => {
    const singleFactProject = { ...project, findings: { findings_observed: 'Activity at the rear wall' } };
    const answer = answerProjectReportQuestion({ question: 'What did you find?', project: singleFactProject, payload, intent: 'findings' });
    expect(answer).toBe('Findings observed: Activity at the rear wall.');
    expect(answer).not.toContain('\n');
  });
});

describe('service report — every shipped chip answers its own category (AW-06)', () => {
  // "Pest"-style report: no lawnAssessment (matches how a non-lawn service
  // report is actually built — lawnAssessment is lawn-only).
  const pestData = {
    serviceDisplayName: 'Pest Control',
    applications: [{
      id: 'app-1',
      product: { name: 'Taurus SC', active_ingredient: 'Fipronil', epa_reg: 'epa-1', reentry_hours: 4 },
      applicationArea: 'Exterior perimeter',
      method: 'perimeter_spray',
    }],
    dynamicContext: {
      reentry: { customerSummary: 'Treated areas are ready for normal use.' },
      premiumExperience: { primaryMove: { title: 'Recheck bait stations at the next visit.' } },
    },
    pressureIndex: 1.8,
    findings: [{ title: 'Ant activity noted', detail: 'Near the garage.', recommendation: 'Keep pet food sealed.' }],
  };
  const nextAppointment = { service_type: 'Pest Control', scheduled_date: '2026-10-01', window_start: '09:00:00' };

  // "Lawn"-style report: carries a weekly watering plan and a lawn
  // assessment score breakdown, the way the actual lawn report builder does.
  const lawnData = {
    serviceDisplayName: 'Lawn Care',
    serviceLine: 'lawn',
    applications: [{ id: 'lawn-app-1', product: { name: 'Fertilizer blend' }, method: 'broadcast_spray', applicationArea: 'Front and back yard' }],
    dynamicContext: {},
    reportV2: {
      water: { weekPlan: { title: 'This week: check the rain before you water', detail: 'Leave the turf irrigation off for now.' } },
    },
    lawnAssessment: {
      scores: { turfDensity: 70, weedSuppression: 55, colorHealth: 60, stressDamage: 40, overallScore: 62 },
      snapshot: { summary: 'Lawn snapshot summary.', findings: [{ customerCopy: 'Thin patch by the mailbox.' }] },
      recommendationCards: [{ customerCopy: 'Keep mowing at 3.5 inches.' }],
    },
    findings: [],
  };

  // --- The two AW-06 audit reproduction questions -----------------------
  test('AW-06: "What was applied outside today?" answers with the recorded treatment, not a re-entry hijack', () => {
    const answer = answerServiceReportQuestion({ question: 'What was applied outside today?', data: pestData });
    expect(answer).toMatch(/Taurus SC/);
    expect(answer).toMatch(/Sources used: this service report/);
    expect(answer).not.toMatch(/No re-entry timer/);
  });

  test('AW-06: "When can my pets go back out?" answers with re-entry guidance or an explicit safe handoff', () => {
    const answer = answerServiceReportQuestion({ question: 'When can my pets go back out?', data: pestData });
    expect(answer).toBe('Treated areas are ready for normal use.');
  });

  test('AW-06: with no recorded interval, the pets question gets an explicit safe handoff, not a generic summary', () => {
    const noWindowData = { ...pestData, dynamicContext: {} };
    const answer = answerServiceReportQuestion({ question: 'When can my pets go back out?', data: noWindowData });
    expect(answer).toMatch(/No re-entry timer was recorded/);
    expect(answer).toMatch(/call or text \(941\) 297-5749/);
    expect(answer).not.toMatch(/This service is complete/);
  });

  // --- Plural/inflected safety words (the matcher had "pet" but missed "pets") ---
  test.each(['pet', 'pets', 'dog', 'dogs', 'cat', 'cats', 'kid', 'kids', 'child', 'children'])(
    'safety subject "%s" routes to the re-entry answer',
    (word) => {
      const answer = answerServiceReportQuestion({ question: `Is it safe for my ${word} to go back outside?`, data: pestData });
      expect(answer).toBe('Treated areas are ready for normal use.');
    },
  );

  // --- Location words alone must not hijack a treatment question ---------
  test.each([
    'What was applied inside today?',
    'What was sprayed outside?',
    'What products were used inside the house?',
  ])('"%s" is a treatment question, not a location-hijacked re-entry answer', (question) => {
    const answer = answerServiceReportQuestion({ question, data: pestData });
    expect(answer).toMatch(/Sources used: this service report/);
  });

  // --- Non-lawn shipped chips (ReportViewPage.jsx reportAskPrompts) -------
  test('chip "When can I re-enter treated areas?" answers re-entry', () => {
    expect(answerServiceReportQuestion({ question: 'When can I re-enter treated areas?', data: pestData }))
      .toBe('Treated areas are ready for normal use.');
  });

  test('chip "What areas were treated?" answers the recorded treatment', () => {
    expect(answerServiceReportQuestion({ question: 'What areas were treated?', data: pestData }))
      .toMatch(/Sources used: this service report/);
  });

  test('chip "Why was <product> used?" answers the recorded treatment', () => {
    expect(answerServiceReportQuestion({ question: 'Why was Taurus SC used?', data: pestData }))
      .toMatch(/Sources used: this service report/);
  });

  test('chip "Why were these products used?" answers the recorded treatment', () => {
    expect(answerServiceReportQuestion({ question: 'Why were these products used?', data: pestData }))
      .toMatch(/Sources used: this service report/);
  });

  test('chip "What does Pest Pressure mean?" answers with the pressure trend', () => {
    expect(answerServiceReportQuestion({ question: 'What does Pest Pressure mean?', data: pestData }))
      .toMatch(/pressure index is 1\.8/);
  });

  test('chip "What should I do about the inaccessible area?" answers customer next steps', () => {
    expect(answerServiceReportQuestion({ question: 'What should I do about the inaccessible area?', data: pestData }))
      .toMatch(/Priority next step: Recheck bait stations/);
  });

  // AW-06: previously hijacked by the bare "next" appointment branch.
  test('chip "What should I watch for next?" answers customer next steps, not an appointment date', () => {
    const answer = answerServiceReportQuestion({ question: 'What should I watch for next?', data: pestData, nextAppointment });
    expect(answer).toMatch(/Priority next step: Recheck bait stations/);
    expect(answer).not.toMatch(/Your next appointment is/);
  });

  test('chip "When is my next service?" answers the next appointment', () => {
    const answer = answerServiceReportQuestion({ question: 'When is my next service?', data: pestData, nextAppointment });
    expect(answer).toMatch(/Your next appointment is/);
  });

  // The fill chips that keep every report at three questions (owner 2026-10-22,
  // ReportViewPage.jsx reportAskPrompts). A mosquito report never gets the AI
  // answer, so these rule answers are what its customer reads.
  test('chip "What did you find today?" answers the findings', () => {
    expect(answerServiceReportQuestion({ question: 'What did you find today?', data: pestData, nextAppointment }))
      .toMatch(/Ant activity noted/);
  });

  test('chip "What can I do to cut down mosquitoes?" answers customer next steps', () => {
    expect(answerServiceReportQuestion({ question: 'What can I do to cut down mosquitoes?', data: pestData, nextAppointment }))
      .toMatch(/Priority next step: Recheck bait stations/);
  });

  // Every fill question (all lines) gets its own routed answer from the fixed rules even on a report with no data
  // to quote, never the generic "this service is complete" line (Codex #6452).
  test.each([
    ['What should I watch for next?', 'next_steps'],
    ['What did you find today?', 'findings'],
    ['When is my next service?', 'next_visit'],
    ['How is my lawn trending?', 'results'],
    ['What can I do to cut down mosquitoes?', 'next_steps'],
  ])('fill chip "%s" routes to %s with no report data', (question, topic) => {
    expect(routeServiceReportQuestion({ question, data: {}, nextAppointment: null }).topic).toBe(topic);
  });
  test.each([
    'When can we go outside again?',
    'Can the kids play outdoors now?',
  ])('location-only re-entry question "%s" still gets the re-entry answer', (question) => {
    const answer = answerServiceReportQuestion({ question, data: pestData });
    expect(answer).not.toMatch(/service is complete/i);
    expect(answer).not.toMatch(/Your next appointment is/);
    expect(answer).not.toMatch(/Taurus SC/);
  });

  test('the no-timer re-entry handoff makes no blanket safety claim', () => {
    const answer = answerServiceReportQuestion({ question: 'When can my pets go back out?', data: { ...pestData, dynamicContext: {} } });
    expect(answer).toMatch(/confirm the timing/);
    expect(answer).not.toMatch(/\bsafe\b/i);
  });

  test.each([
    'When can I go inside after the treatment?',
    'Can I go indoors after the application? How long until I can go in?',
    'Is it okay to be outside after you sprayed?',
    'Can I go outside now that it was applied?',
  ])('temporal re-entry question naming the treatment gets re-entry: %s', (question) => {
    const answer = answerServiceReportQuestion({ question, data: pestData });
    expect(answer).toBe(answerServiceReportQuestion({ question: 'When can my pets go back out?', data: pestData }));
  });

  test('"Did you see any ants indoors?" reaches the findings answer', () => {
    const answer = answerServiceReportQuestion({ question: 'Did you see any ants indoors?', data: pestData });
    expect(answer).toBe(answerServiceReportQuestion({ question: 'What did you find?', data: pestData }));
  });

  test.each([
    'Is the weed treatment working?',
    'Is the product improving the weeds?',
  ])('effectiveness question naming the treatment gets the trend answer: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: lawnData }))
      .toBe(answerServiceReportQuestion({ question: 'Is my lawn getting better?', data: lawnData }));
  });

  test.each([
    'Is the treatment working?',
    'Is the product helping?',
  ])('bare effectiveness question naming the treatment gets the trend answer: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: lawnData }))
      .toBe(answerServiceReportQuestion({ question: 'Is my lawn getting better?', data: lawnData }));
  });

  test('"What damage did you find?" on a pest report gets the findings answer', () => {
    expect(answerServiceReportQuestion({ question: 'What damage did you find?', data: pestData }))
      .toBe(answerServiceReportQuestion({ question: 'What did you find?', data: pestData }));
  });

  test('"Should I schedule my next appointment?" gets the appointment answer', () => {
    expect(answerServiceReportQuestion({ question: 'Should I schedule my next appointment?', data: pestData, nextAppointment }))
      .toMatch(/Your next appointment is/);
  });

  test('explicit advice wording outranks a lawn-trend subject', () => {
    expect(answerServiceReportQuestion({ question: 'What do you recommend for the stress areas?', data: lawnData }))
      .toBe(answerServiceReportQuestion({ question: 'What do you recommend?', data: lawnData }));
  });

  // codex #4839 round 5: intent verbs outrank topic nouns.
  test.each([
    'What did you find while treating?',
    'What did you find while spraying?',
  ])('observation verb outranks a treatment inflection: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData }))
      .toBe(answerServiceReportQuestion({ question: 'What did you find?', data: pestData }));
  });

  test('preparation wording outranks the appointment noun; "Should I schedule…" stays scheduling', () => {
    expect(answerServiceReportQuestion({ question: 'What should I do before my next visit?', data: pestData, nextAppointment }))
      .not.toMatch(/Your next appointment is/);
    expect(answerServiceReportQuestion({ question: 'Should I schedule my next appointment?', data: pestData, nextAppointment }))
      .toMatch(/Your next appointment is/);
  });

  test.each([
    'Are my pets okay after the ant treatment?',
    'Is my dog okay after the pest treatment?',
  ])('a pest noun does not suppress a genuine pet safety question: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData }))
      .toBe(answerServiceReportQuestion({ question: 'When can my pets go back out?', data: pestData }));
  });

  // codex #4839 round 6: precedence follows the question's form.
  test.each([
    'When will you come back in October?',
    'Will you be back in two weeks?',
    "When is my next appointment for the kids' room?",
    "When is the next visit for my dogs' area?",
  ])('scheduled returns and appointment questions naming kids/pets go to the appointment: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData, nextAppointment })).toMatch(/Your next appointment is/);
  });

  test('"What do you recommend after spraying?" gets next steps, not the applied products', () => {
    expect(answerServiceReportQuestion({ question: 'What do you recommend after spraying?', data: pestData, nextAppointment }))
      .toBe(answerServiceReportQuestion({ question: 'What do you recommend?', data: pestData, nextAppointment }));
  });

  test("\"Was there any activity near my dogs' bowls?\" gets findings, not re-entry", () => {
    expect(answerServiceReportQuestion({ question: "Was there any activity near my dogs' bowls?", data: pestData }))
      .toBe(answerServiceReportQuestion({ question: 'What did you find?', data: pestData }));
  });

  test.each([
    'What is the pressure score used for?',
    'How is Pest Pressure used?',
  ])('a pressure/score question with generic "used" gets the trend answer: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData })).not.toMatch(/Sources used: this service report/);
  });

  test.each([
    'I was wondering when my next treatment is',
    'I was curious when you will spray again',
  ])('an unrelated past verb does not cancel a future treatment cue: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData, nextAppointment })).toMatch(/Your next appointment is/);
  });

  test.each([
    'What was applied at my last appointment?',
    "Which product did you use at today's appointment?",
  ])('a past-appointment treatment question returns the applied products: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData, nextAppointment })).toMatch(/Sources used: this service report/);
  });

  test.each([
    'Did the treatment harm my pets?',
    'Were dangerous chemicals applied near my cats?',
  ])('hazard wording keeps a past treatment question on pet safety: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData }))
      .toBe(answerServiceReportQuestion({ question: 'When can my pets go back out?', data: pestData }));
  });

  test.each([
    'When are you spraying?',
    'When are you treating the lawn?',
  ])('a bare when-question about treating is scheduling: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData, nextAppointment })).toMatch(/Your next appointment is/);
  });

  test.each([
    'What changed about the treatment?',
    'Did you change the product?',
    'What treatment was applied before my next visit?',
    'What product did you use before my next appointment?',
  ])('a treatment question with "change" or "before my next" gets the applied answer: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData, nextAppointment })).toMatch(/Sources used: this service report/);
  });

  test('"How did the pressure change?" still gets the trend answer', () => {
    expect(answerServiceReportQuestion({ question: 'How did the pressure change?', data: pestData }))
      .toMatch(/pressure index is 1\.8/);
  });

  test.each([
    'Can I be back inside in two hours?',
    'Can my dog be back outside in an hour?',
  ])('customer re-entry with a time is re-entry, not a scheduled return: %s', (question) => {
    const answer = answerServiceReportQuestion({ question, data: pestData, nextAppointment });
    expect(answer).not.toMatch(/Your next appointment is/);
    expect(answer).toMatch(/ready for normal use|re-entry/i);
  });

  test.each([
    'Will the pests be back in summer?',
    'Will ants be back in two weeks?',
  ])('pests coming back is not a scheduled technician return: %s', (question) => {
    const answer = answerServiceReportQuestion({ question, data: pestData, nextAppointment });
    expect(answer).not.toMatch(/Your next appointment is/);
    expect(answer).not.toMatch(/ready for normal use|re-entry/i);
    expect(answer).toMatch(/activity|found|pressure/i);
  });

  test.each([
    'What do you recommend before my next appointment?',
    'Do you have any recommendations for my next visit?',
  ])('advice wording outranks appointment nouns: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData, nextAppointment })).toMatch(/next step/i);
  });

  test('"Can I ask what chemical was applied near my pets?" gets the applied answer', () => {
    expect(answerServiceReportQuestion({ question: 'Can I ask what chemical was applied near my pets?', data: pestData, nextAppointment }))
      .toMatch(/Sources used: this service report/);
  });

  test('a pet reaction reported with an observation verb gets re-entry guidance', () => {
    expect(answerServiceReportQuestion({ question: 'I noticed my dog got sick after the treatment. Is that dangerous?', data: pestData, nextAppointment }))
      .toMatch(/ready for normal use|re-entry/i);
  });

  test('"How did the treatment affect the pressure score?" gets the trend answer', () => {
    expect(answerServiceReportQuestion({ question: 'How did the treatment affect the pressure score?', data: pestData }))
      .not.toMatch(/Sources used: this service report/);
  });

  test('"When is my next treatment after today?" goes to the appointment', () => {
    expect(answerServiceReportQuestion({ question: 'When is my next treatment after today?', data: pestData, nextAppointment }))
      .toMatch(/Your next appointment is/);
  });

  test.each([
    'When are you spraying next?',
    'What are you treating next?',
    'When is the next treatment?',
    'Can I see my next appointment?',
  ])('future treatment timing / appointment lookup goes to the appointment: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData, nextAppointment })).toMatch(/Your next appointment is/);
  });

  test.each([
    "What did you spray near my dogs' beds?",
    "Which product did you use by the kids' toys?",
    "What treatment was applied near my pets' bowls?",
  ])('a what/which treatment question outranks a pet noun: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData })).toMatch(/Sources used: this service report/);
  });

  test.each([
    'When is my next appointment outdoors?',
    'What time is my appointment indoors?',
  ])('appointment wording outranks a bare location word: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData, nextAppointment })).toMatch(/Your next appointment is/);
  });

  test.each([
    "Why did you spray near my dogs' beds?",
    'Why was product applied near my pets?',
    'Were chemicals applied around my cats?',
  ])('any past-tense treatment question outranks a bare pet noun: %s', (question) => {
    expect(answerServiceReportQuestion({ question, data: pestData })).toMatch(/Sources used: this service report/);
  });

  test('"Did you notice the lawn improving?" gets the trend answer, not findings', () => {
    expect(answerServiceReportQuestion({ question: 'Did you notice the lawn improving?', data: lawnData }))
      .toBe(answerServiceReportQuestion({ question: 'Is my lawn getting better?', data: lawnData }));
  });

  test('"When will you come back?" is a scheduling question, not re-entry', () => {
    const answer = answerServiceReportQuestion({ question: 'When will you come back?', data: pestData, nextAppointment });
    expect(answer).toMatch(/Your next appointment is/);
  });

  // AW-06 r1: a findings/observation cue paired with a location word is not
  // a re-entry question — "outdoors"/"indoors" describes WHERE something was
  // found, not a request to know when it's safe to go there.
  test('"What did you find outdoors?" is a findings question, not re-entry', () => {
    const answer = answerServiceReportQuestion({ question: 'What did you find outdoors?', data: pestData });
    expect(answer).not.toBe('Treated areas are ready for normal use.');
    expect(answer).toMatch(/Ant activity noted/i);
  });

  test('"Did you see any ants indoors?" is not a re-entry question', () => {
    const answer = answerServiceReportQuestion({ question: 'Did you see any ants indoors?', data: pestData });
    expect(answer).not.toBe('Treated areas are ready for normal use.');
  });

  // Regression: the new findings-cue guard on isReentryIntent must not
  // swallow the genuine location-only re-entry questions below (already
  // covered by the "Location words alone" table above), reconfirmed here
  // against the two audit-named phrasings specifically.
  test.each([
    'When can we go outside again?',
    'Can the kids play outdoors now?',
  ])('"%s" still gets the re-entry answer (findings cue guard does not swallow it)', (question) => {
    const answer = answerServiceReportQuestion({ question, data: pestData });
    expect(answer).toBe('Treated areas are ready for normal use.');
  });

  // --- Lawn V2 insight chips (category-specific, ReportViewPage.jsx QUESTION_BY_CATEGORY) ---
  test('"Is it safe to water after today\'s treatment?" gets the watering answer, not re-entry', () => {
    expect(answerServiceReportQuestion({ question: "Is it safe to water after today's treatment?", data: lawnData }))
      .toMatch(/irrigation off|before you water/);
  });

  test('chip "Am I watering the right amount?" answers with the weekly watering plan', () => {
    expect(answerServiceReportQuestion({ question: 'Am I watering the right amount?', data: lawnData }))
      .toBe('This week: check the rain before you water Leave the turf irrigation off for now.');
  });

  test('chip "How do I keep the weeds from spreading?" answers with the findings of this visit, no score', () => {
    expect(answerServiceReportQuestion({ question: 'How do I keep the weeds from spreading?', data: lawnData }))
      .toMatch(/^Lawn snapshot summary\.\nThin patch by the mailbox\./);
  });

  test('chip "What are the stress areas you flagged?" answers with the findings of this visit, no score', () => {
    expect(answerServiceReportQuestion({ question: 'What are the stress areas you flagged?', data: lawnData }))
      .toMatch(/^Lawn snapshot summary\.\nThin patch by the mailbox\./);
  });

  test('chip "How can I thicken up the thin areas?" answers with the findings of this visit, no score', () => {
    expect(answerServiceReportQuestion({ question: 'How can I thicken up the thin areas?', data: lawnData }))
      .toMatch(/^Lawn snapshot summary\.\nThin patch by the mailbox\./);
  });

  test('chip "How do I get more even color?" answers with the findings of this visit, no score', () => {
    expect(answerServiceReportQuestion({ question: 'How do I get more even color?', data: lawnData }))
      .toMatch(/^Lawn snapshot summary\.\nThin patch by the mailbox\./);
  });

  // Known pre-existing architecture gap, not introduced by this fix and out
  // of this fix's scope to redesign: there is no dedicated mowing-guidance
  // answer function, so this chip currently maps onto the lawn trend/score
  // answer via the "lawn" keyword rather than mowing-specific advice. It at
  // least never falls into the generic "service is complete" fallback.
  test('chip "What mowing height is best for my lawn?" answers with lawn context, not the generic fallback', () => {
    const answer = answerServiceReportQuestion({ question: 'What mowing height is best for my lawn?', data: lawnData });
    expect(answer).not.toMatch(/This service is complete/);
  });

  test('chip "Can you follow up on what I flagged?" answers customer next steps', () => {
    expect(answerServiceReportQuestion({ question: 'Can you follow up on what I flagged?', data: lawnData }))
      .toMatch(/Recommended next step: Keep mowing at 3\.5 inches/);
  });

  test('"What is my lawn score?" is answered with the findings, never the saved score', () => {
    const data = { ...lawnData, lawnAssessment: { ...lawnData.lawnAssessment, scores: { overallScore: 82, turfDensity: 80, weedSuppression: 90, colorHealth: 78, stressDamage: 61 } } };
    const answer = answerServiceReportQuestion({ question: 'What is my lawn score?', data });
    expect(answer).toMatch(/^Lawn snapshot summary\./);
    expect(answer).not.toMatch(/82|80|90|78|61|%|overall/);
  });

  test('chip "How is my lawn trending?" answers with the findings of this visit, no score', () => {
    expect(answerServiceReportQuestion({ question: 'How is my lawn trending?', data: lawnData }))
      .toMatch(/^Lawn snapshot summary\.\nThin patch by the mailbox\./);
  });

  // AW-06 r1: a question that names both a treatment cue and a lawn-trend
  // cue ("weeds", "thin areas") is asking about what was applied, not the
  // score breakdown — treatment cues must win when both match.
  test('"What was applied to the weeds?" answers with the recorded treatment, not the lawn trend', () => {
    const answer = answerServiceReportQuestion({ question: 'What was applied to the weeds?', data: lawnData });
    expect(answer).toMatch(/Sources used: this service report/);
    expect(answer).not.toMatch(/Lawn snapshot summary|weed control/i);
  });

  test('"What did you spray on the thin areas?" answers with the recorded treatment, not the lawn trend', () => {
    const answer = answerServiceReportQuestion({ question: 'What did you spray on the thin areas?', data: lawnData });
    expect(answer).toMatch(/Sources used: this service report/);
    expect(answer).not.toMatch(/Lawn snapshot summary|overall/i);
  });

  // --- codex #4839 round-4 P2 4109926453: post-treatment location question,
  // motion word before the temporal phrase, as a single sentence (not
  // padded with a second "How long ... go in" sentence) — locks in that the
  // REENTRY_TEMPORAL_RE "can I go <location>" alternative already covers
  // this exact wording without depending on a second sentence.
  test.each([
    'Can I go indoors after the application?',
    'Can I go outside after the treatment?',
  ])('post-treatment location question "%s" reaches re-entry on its own, with no second sentence', (question) => {
    const answer = answerServiceReportQuestion({ question, data: pestData });
    expect(answer).toBe('Treated areas are ready for normal use.');
    expect(answer).not.toMatch(/Sources used: this service report/);
  });

  // --- codex #4839 round-4 P2 4109926455: lawn-trend subjects gated on the
  // report actually carrying lawn data — on a pest report these words
  // describe a FINDING, not a lawn score, and must reach answerFindings.
  test.each([
    'Where was the damage?',
    'What color were the ants?',
  ])('"%s" on a pest report reaches the findings answer, not the lawn-trend answer', (question) => {
    const answer = answerServiceReportQuestion({ question, data: pestData });
    expect(answer).toMatch(/Ant activity noted/i);
    expect(answer).not.toMatch(/pressure index/i);
  });

  // --- codex #4839 round-4 P2 4109926456: findings cues override plural pet
  // nouns, while a genuine pet re-entry question still reaches re-entry.
  test('"Did you find ants near the pet bowls?" reaches the findings answer, not re-entry', () => {
    const answer = answerServiceReportQuestion({ question: 'Did you find ants near the pet bowls?', data: pestData });
    expect(answer).toMatch(/Ant activity noted/i);
    expect(answer).not.toBe('Treated areas are ready for normal use.');
  });

  test('"When can my pets go out?" still reaches the re-entry answer', () => {
    const answer = answerServiceReportQuestion({ question: 'When can my pets go out?', data: pestData });
    expect(answer).toBe('Treated areas are ready for normal use.');
  });

  // --- codex #4839 round-4 P2 4109926457: appointment cues outrank a
  // treatment inflection ("applying") in the same question.
  test('"What are you applying at my next appointment?" answers the next appointment, not today\'s application', () => {
    const answer = answerServiceReportQuestion({ question: 'What are you applying at my next appointment?', data: pestData, nextAppointment });
    expect(answer).toMatch(/Your next appointment is/);
    expect(answer).not.toMatch(/Sources used: this service report/);
  });
});
