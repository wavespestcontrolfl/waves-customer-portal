// client/src/constants/phoneNumbers.js
//
// Shared Twilio business-number constants for the admin Communications surface
// (CommunicationsPageV2 and CallLogTabV2).
//   - ALL_NUMBERS        (sender-picker groups)
//   - REPLY_LINE_NUMBERS (Waves lines no sender picker offers)
//   - NUMBER_LABEL_MAP   (E.164 number -> human label)
import { TECH_LINE_NUMBERS } from "./techLines";

const ALL_NUMBERS = [
  {
    group: "GBP Locations",
    numbers: [
      {
        number: "+19412975749",
        formatted: "(941) 297-5749",
        label: "wavespestcontrol.com (main)",
      },
      {
        number: "+19413187612",
        formatted: "(941) 318-7612",
        label: "Waves Pest Control Lakewood Ranch",
      },
      {
        number: "+19412972606",
        formatted: "(941) 297-2606",
        label: "Waves Pest Control Sarasota",
      },
      {
        number: "+19412973337",
        formatted: "(941) 297-3337",
        label: "Waves Pest Control Venice",
      },
      {
        number: "+19412972817",
        formatted: "(941) 297-2817",
        label: "Waves Pest Control Parrish",
      },
    ],
  },
  {
    group: "Pest Control Domains",
    numbers: [
      {
        number: "+19412838194",
        formatted: "(941) 283-8194",
        label: "bradentonflexterminator.com",
      },
      {
        number: "+19413265011",
        formatted: "(941) 326-5011",
        label: "bradentonflpestcontrol.com",
      },
      {
        number: "+19412972671",
        formatted: "(941) 297-2671",
        label: "sarasotaflpestcontrol.com",
      },
      {
        number: "+19412135203",
        formatted: "(941) 213-5203",
        label: "palmettoexterminator.com",
      },
      {
        number: "+19412943355",
        formatted: "(941) 294-3355",
        label: "palmettoflpestcontrol.com",
      },
      {
        number: "+19419098995",
        formatted: "(941) 909-8995",
        label: "parrishexterminator.com",
      },
      {
        number: "+19412535279",
        formatted: "(941) 253-5279",
        label: "parrishpestcontrol.com",
      },
      {
        number: "+19413187765",
        formatted: "(941) 318-7765",
        label: "sarasotaflexterminator.com",
      },
      {
        number: "+19412998937",
        formatted: "(941) 299-8937",
        label: "veniceexterminator.com",
      },
      {
        number: "+19412411388",
        formatted: "(941) 241-1388",
        label: "veniceflpestcontrol.com",
      },
      {
        number: "+19412589109",
        formatted: "(941) 258-9109",
        label: "northportflpestcontrol.com",
      },
      {
        number: "+19412402066",
        formatted: "(941) 240-2066",
        label: "wavespestcontrol.com/north-port",
      },
    ],
  },
  {
    group: "Paid Campaigns",
    numbers: [
      {
        number: "+19412691697",
        formatted: "(941) 269-1697",
        label: "Google Ads — Pest",
      },
      {
        number: "+19418775491",
        formatted: "(941) 877-5491",
        label: "Facebook Ads — Pest",
      },
    ],
  },
  {
    group: "Lawn Care Domains",
    numbers: [
      {
        number: "+19413041850",
        formatted: "(941) 304-1850",
        label: "bradentonfllawncare.com",
      },
      {
        number: "+19412691692",
        formatted: "(941) 269-1692",
        label: "sarasotafllawncare.com",
      },
      {
        number: "+19412077456",
        formatted: "(941) 207-7456",
        label: "parrishfllawncare.com",
      },
      {
        number: "+19414131227",
        formatted: "(941) 413-1227",
        label: "venicelawncare.com",
      },
      {
        number: "+19412413824",
        formatted: "(941) 241-3824",
        label: "waveslawncare.com",
      },
    ],
  },
  {
    group: "Operations",
    numbers: [
      {
        number: "+18559260203",
        formatted: "(855) 926-0203",
        label: "AI Agent",
      },
      {
        number: "+19412412459",
        formatted: "(941) 241-2459",
        label: "Waves Van",
      },
    ],
  },
  {
    // Per-tech lines — one shared list with the Team tab picker.
    group: "Tech Lines",
    numbers: TECH_LINE_NUMBERS,
  },
];

// Waves lines no sender picker offers: the main site's web-only line
// (server/config/twilio-numbers.js). It answers only a person who reached
// Waves on it (server/services/website-line-contact.js), so it is never a
// choice in a "From" list. It is still ours: labels, the Calls callback
// target and the callback line count it.
const REPLY_LINE_NUMBERS = [
  {
    number: "+19412542617",
    formatted: "(941) 254-2617",
    label: "Main site web-only line",
  },
];

// Flat lookup: number -> label
const NUMBER_LABEL_MAP = {};
[...ALL_NUMBERS.flatMap((g) => g.numbers), ...REPLY_LINE_NUMBERS].forEach((n) => {
  NUMBER_LABEL_MAP[n.number] = n.label;
});

export { ALL_NUMBERS, REPLY_LINE_NUMBERS, NUMBER_LABEL_MAP };
