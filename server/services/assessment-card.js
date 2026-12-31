'use strict';

// The technician's Waves Assessment card, a sales brief: Prep, Ask, Walk, Offer and Close, on the stop, on the visit's SOP and in the library. Its words
// are in the client's AssessmentCard.jsx; this gives it the equipment and the pictures. READ ONLY.
const { ASSESSMENT_CARD_GEAR, withGearPhotos, GEAR } = require('./visit-gear');

const isAssessment = (of) => of?.programKey === 'assessment';

function assessmentCard() {
  const gear = ASSESSMENT_CARD_GEAR.map((key) => ({ key, name: GEAR[key].name }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Prep', 'Ask', 'Walk', 'Offer', 'Close'],
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo }) => [key, { name, photo }])),
  };
}

const attachAssessmentCards = (procedures) => {
  procedures.filter(isAssessment).forEach((procedure) => { procedure.assessment = assessmentCard(); });
};

const withAssessmentCard = (sop) => (sop?.available && isAssessment(sop.service) ? { ...sop, assessment: assessmentCard() } : sop);

module.exports = { attachAssessmentCards, withAssessmentCard };
