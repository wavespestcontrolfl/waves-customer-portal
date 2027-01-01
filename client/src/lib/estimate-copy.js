export const SERVICE_COPY = {
  pest_control: {
    headline: "Hey {first}, choose your pest control option.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your property before pricing this estimate',
    aiBody: 'We reviewed your home, lot, and pest-risk factors before pricing this plan.',
    askChips: [
      'How do you handle ants?',
      'Can you treat inside?',
      'When am I charged?',
      'What happens after approval?',
    ],
    priceWording: {},
  },
  rodent: {
    headline: "Hey {first}, here's your rodent remediation plan.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed rodent activity signals at your property',
    aiBody: 'We reviewed property conditions linked to rodent pressure and entry risk.',
    askChips: [
      'Trapping vs exclusion?',
      'Do I need sanitation?',
      'Is the inspection fee credited?',
      "How long until they're gone?",
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this plan.",
    },
  },
  tree_shrub: {
    headline: "Hey {first}, choose your tree & shrub option.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your beds and trees before pricing this estimate',
    aiBody: 'We reviewed your beds, trees, and treatment needs before pricing this plan.',
    askChips: [
      'Which trees get treated?',
      'What gets applied?',
      'When do visits start?',
      'Can I prepay annually?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this plan.",
    },
  },
  mosquito: {
    headline: "Hey {first}, choose your mosquito control option.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your lot and mosquito pressure before pricing this estimate',
    aiBody: 'We reviewed your lot, resting zones, and mosquito pressure before pricing this plan.',
    askChips: [
      'How long does each visit last?',
      'What precautions should I follow for pets and children?',
      'When does the season start?',
      'What about my pool area?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this plan.",
    },
  },
  // The misting SYSTEM plan: owner-approved Waves AI card copy only (2026-10-30, item E); the chips and per-day line reuse
  // strings that hold for a system. Mirrors the server's SERVICE_COPY.mosquito_misting.
  mosquito_misting: {
    aiEyebrow: 'Waves AI',
    aiTitle: 'Priced from your system layout',
    aiBody: 'Your price is set by your system size and your nozzle and riser count.',
    askChips: [
      'How long does each visit last?',
      'What precautions should I follow for pets and children?',
      'What about my pool area?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this plan.",
    },
  },
  // Bed Weed Control, the plan (owner 2027-01-01). Same card words as the one-time job (estimate-one-time-copy.json).
  bed_weed_control: {
    aiEyebrow: 'Waves AI',
    aiTitle: 'Priced from the size of your beds',
    aiBody: 'Your price is set by the size of your landscape beds.',
    askChips: [
      'What precautions should I follow for pets and children?',
      'How often do you come out?',
      'When am I charged?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this plan.",
    },
  },
  termite_bait: {
    headline: "Hey {first}, choose your termite protection option.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your termite perimeter before pricing this estimate',
    aiBody: 'We reviewed your home, lot, and termite perimeter before pricing this plan.',
    askChips: [
      "What's monitored?",
      'How often are stations checked?',
      'Who looks after the stations?',
      'What about active termites?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this plan.",
    },
  },
  foam_recurring: {
    headline: "Hey {first}, choose your recurring foam treatment option.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your foam treatment scope before pricing this plan',
    aiBody: 'We reviewed the drill points and treatment areas before pricing this recurring foam plan.',
    askChips: [
      'What does each visit cover?',
      'How often do you come out?',
      'Can I prepay annually?',
      'What about active termites?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this plan.",
    },
  },
  termite_trenching: {
    headline: "Hey {first}, here's your termite trenching quote.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI mapped your trenching path and confirmed required linear feet',
    aiBody: 'We measured the trenching path and linear footage used for this quote.',
    askChips: [
      'How long does the barrier last?',
      'Do you drill the concrete or driveway?',
      'What product is used?',
      "What's covered?",
      'Do you renew it?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this quote.",
    },
  },
  pre_slab_termiticide: {
    headline: "Hey {first}, here's your pre-slab termite treatment quote.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed the treatment area before pricing this estimate',
    aiBody: 'We priced the pre-slab soil treatment from the measured treatment area, selected product, and warranty option.',
    askChips: [],
    priceWording: {
      dayLine: "That's about {amount}/day for this quote.",
    },
  },
  lawn_care: {
    headline: "Hey {first}, choose your lawn care option.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your lawn before pricing this estimate',
    aiBody: 'We reviewed your lawn size, turf type, and treatment needs before pricing this plan.',
    askChips: [
      'How does your lawn assessment tech work?',
      'What lawn issues do you check?',
      'When do visits start?',
      'What about weeds?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for lawn care.",
    },
  },
  bora_care: {
    headline: "Hey {first}, here's your Bora-Care wood treatment quote.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your wood-treatment areas before pricing this estimate',
    aiBody: 'We priced the Bora-Care borate wood treatment from the measured attic and surface areas and the product application rate.',
    askChips: [
      'What does Bora-Care treat?',
      'What precautions should I follow with Bora-Care around pets and children?',
      'What product is used for Bora-Care?',
      'When should this be done?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this quote.",
    },
  },
  wdo_inspection: {
    headline: "Hey {first}, here's your WDO inspection quote.",
    aiEyebrow: 'Your inspection',
    aiTitle: 'Your WDO inspection was prepared for this property',
    aiBody: 'This quote covers the wood-destroying organism inspection and required Florida reporting for the property shown above.',
    askChips: [],
    priceWording: {},
  },
  termite_foam: {
    headline: "Hey {first}, here's your termite foam treatment quote.",
    aiEyebrow: 'Your treatment plan',
    aiTitle: 'This quote was prepared for the targeted termite treatment area',
    aiBody: 'This is a localized foam treatment for the identified termite treatment area, not a recurring pest-control plan.',
    askChips: ['Where will the foam be applied?', 'What does this treatment cover?', 'What precautions should I follow for this application?', 'How do I schedule the treatment?'],
    priceWording: {},
  },
  trap_only: {
    headline: "Hey {first}, here's your trap-only monitoring plan.",
    aiEyebrow: 'Your monitoring plan',
    aiTitle: 'This trap-only plan was prepared for your property',
    aiBody: 'The plan separates the initial setup and inspection from the ongoing trap-monitoring service and its scheduled cadence.',
    askChips: ['What is included in setup?', 'How often are traps checked?', 'What happens if I need an extra callback?', 'How is the monitoring plan billed?'],
    priceWording: {},
  },
  // Commercial — grounded in standing owner terms only (no residential
  // guarantee claims); mirrors the GLASS_COMMERCIAL pack in
  // estimate-glass-copy.js so the non-glass fallbacks agree with it.
  commercial: {
    headline: "Hey {first}, here's your commercial service plan.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your property before pricing this plan',
    aiBody: 'We measured your building, lot, and grounds from satellite imagery and county property records before pricing this plan.',
    askChips: [
      'What does each visit include?',
      'Do you treat inside the units?',
      'What if a tenant reports a pest?',
      'How do I cancel if I need to?',
    ],
    priceWording: {},
  },
  // Terms-neutral commercial (codex #3281 r3) — mirrors the
  // GLASS_COMMERCIAL_NEUTRAL pack: authored proposals and non-pest
  // commercial subtypes must not inherit the pest pack's interior/tenant
  // chips or the satellite-measurement claim (an authored proposal may be
  // hand-priced). Claim-free strings only.
  commercial_neutral: {
    headline: "Hey {first}, here's your commercial service plan.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'This plan was prepared for your property',
    aiBody: 'The services and pricing in this plan were scoped to your property specifically.',
    askChips: [
      'What does each visit include?',
      'How often are visits?',
      'How was this priced?',
      'How do I get started?',
    ],
    priceWording: {},
  },
  bundle: {
    headline: "Hey {first}, here's your custom Waves plan.",
    aiEyebrow: 'Waves AI',
    aiTitle: 'Waves AI reviewed your property before pricing this estimate',
    aiBody: 'We reviewed the services, property details, and pricing rules used for this plan.',
    askChips: [
      'What is included in this plan?',
      'How do you handle ants?',
      'How does your lawn assessment tech work?',
      'What precautions should I follow for pets and children?',
    ],
    priceWording: {
      dayLine: "That's about {amount}/day for this plan.",
    },
  },
};

export function estimateCopyFor(category) {
  return SERVICE_COPY[category] || SERVICE_COPY.pest_control;
}
