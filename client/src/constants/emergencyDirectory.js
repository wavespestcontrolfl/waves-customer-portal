// Verified non-customer emergency contacts, SW Florida 24/7 ERs, and two-vehicle
// field playbooks (owner rulings 2026-12-14 & 2026-12-19).
// Strictly separate from customer records, SMS search, and Twilio call bridge.
// Never store private employee personal cell numbers in this client bundle.

export const EMERGENCY_CHECKED_LABEL = 'Checked Dec 2026';

export const CORE_EMERGENCY_CONTACTS = Object.freeze([
  {
    id: '911', name: '911 — Police, Fire & EMS', shortLabel: 'Call 911', phoneDisplay: '911', telHref: 'tel:911', primary: true,
    whenToCall: 'Life-threatening injury, breathing trouble, fainting, chest pain, fire, crash, or personal threat. Do not drive yourself.',
    haveReady: 'Exact street address, cross street, and injury or chemical name.',
  },
  {
    id: 'poison_control', name: 'Poison Control (24/7)', shortLabel: 'Poison Control (800-222-1222)', phoneDisplay: '1-800-222-1222', telHref: 'tel:18002221222', primary: false,
    whenToCall: 'Eye splash, skin exposure, inhaled spray, or accidental ingestion. Free and confidential 24/7.',
    haveReady: 'Product name, active ingredient, and EPA Reg # from the Chemical Index below.',
  },
  {
    id: 'fl_state_watch', name: 'Florida State Watch Office (24/7)', shortLabel: 'FL State Watch (800-320-0519)', phoneDisplay: '1-800-320-0519', telHref: 'tel:18003200519', primary: false,
    whenToCall: 'If any amount reaches water or a storm drain, or leaves the property, call FL State Watch, then Adam. Adam decides on the National Response Center.',
    haveReady: 'Street address, product name, estimated amount spilled, and nearest water or drain.',
  },
  {
    id: 'nrc', name: 'National Response Center (24/7)', shortLabel: 'NRC Federal Spill (800-424-8802)', phoneDisplay: '1-800-424-8802', telHref: 'tel:18004248802', primary: false,
    whenToCall: 'Call FL State Watch, then Adam first — Adam decides on calling the National Response Center.',
    haveReady: 'Location, product EPA Reg #, spill containment status, and product SDS Section 1 hotline if needed.',
  },
]);

export const WAVES_OFFICE_CONTACT = Object.freeze({
  id: 'waves_office', name: 'Waves Office & Dispatch', phoneDisplay: '(941) 297-5749', telHref: 'tel:+19412975749',
});

export const ER_AREAS = Object.freeze([
  'All', 'Bradenton / LWR', 'Parrish', 'Sarasota', 'Venice / North Port', 'Englewood', 'Port Charlotte',
]);

const HOSPITAL_ER = 'Hospital ER · 24 hr';
const FREESTANDING_ER = 'Freestanding ER · 24 hr · Transfer may be needed';

function erEntry(id, area, name, facilityType, phoneDisplay, address) {
  const digits = phoneDisplay.replace(/\D/g, '');
  return Object.freeze({ id, area, name, facilityType, phoneDisplay, telHref: `tel:+1${digits}`, address, verifiedOn: '2026-12-19' });
}

// Verified open 24/7 facilities across Manatee, Sarasota, and Charlotte counties (Dec 2026).
export const VERIFIED_EMERGENCY_ROOMS = Object.freeze([
  erEntry('lwr-medical-center', 'Bradenton / LWR', 'Lakewood Ranch Medical Center', HOSPITAL_ER, '(941) 782-2100', '8330 Lakewood Ranch Blvd, Lakewood Ranch, FL 34202'),
  erEntry('manatee-memorial', 'Bradenton / LWR', 'Manatee Memorial Hospital', HOSPITAL_ER, '(941) 746-5111', '206 2nd St E, Bradenton, FL 34208'),
  erEntry('hca-blake', 'Bradenton / LWR', 'HCA Florida Blake Hospital', HOSPITAL_ER, '(941) 792-6611', '2025 59th St W, Bradenton, FL 34209'),
  erEntry('hca-north-river-ranch', 'Parrish', 'HCA Florida North River Ranch Emergency', FREESTANDING_ER, '(941) 981-6885', '12145 Little River Way, Parrish, FL 34219'),
  erEntry('er-harrison-ranch', 'Parrish', 'ER at Harrison Ranch (Manatee Memorial)', FREESTANDING_ER, '(941) 292-1990', '10820 US-301 N, Parrish, FL 34219'),
  erEntry('smh-sarasota', 'Sarasota', 'Sarasota Memorial Hospital – Sarasota', HOSPITAL_ER, '(941) 917-9000', '1700 S Tamiami Trl, Sarasota, FL 34239'),
  erEntry('smh-lwr-er', 'Sarasota', 'Sarasota Memorial ER at Lakewood Ranch', FREESTANDING_ER, '(941) 262-3000', '7250 University Pkwy, Sarasota, FL 34240'),
  erEntry('hca-sarasota-doctors', 'Sarasota', 'HCA Florida Sarasota Doctors Hospital', HOSPITAL_ER, '(941) 342-1100', '5731 Bee Ridge Rd, Sarasota, FL 34233'),
  erEntry('smh-venice', 'Venice / North Port', 'Sarasota Memorial Hospital – Venice', HOSPITAL_ER, '(941) 261-3000', '2600 Laurel Rd E, North Venice, FL 34275'),
  erEntry('smh-toledo-blade', 'Venice / North Port', 'Sarasota Memorial ER at Toledo Blade', FREESTANDING_ER, '(941) 257-2800', '2345 Bobcat Village Center Rd, North Port, FL 34288'),
  erEntry('hca-englewood', 'Englewood', 'HCA Florida Englewood Hospital', HOSPITAL_ER, '(941) 475-6571', '700 Medical Blvd, Englewood, FL 34223'),
  erEntry('adventhealth-port-charlotte', 'Port Charlotte', 'AdventHealth Port Charlotte', HOSPITAL_ER, '(941) 766-4121', '2500 Harbor Blvd, Port Charlotte, FL 33952'),
  erEntry('hca-fawcett', 'Port Charlotte', 'HCA Florida Fawcett Hospital', HOSPITAL_ER, '(941) 629-1181', '21298 Olean Blvd, Port Charlotte, FL 33952'),
]);

export const SOS_PLAYBOOKS = Object.freeze([
  {
    id: 'chemical_exposure', title: '1. Chemical Exposure / Eye Splash',
    steps: [
      'Shut valve; flush 15–20 min with the fresh-water tank or nearest hose spigot. Never a mix tank.',
      'Look up active tank chemical below for EPA Reg #, Signal Word & SDS (or use the offline SDS folder on your phone).',
      'Call 911 or Poison Control (1-800-222-1222), then call Adam at once and tap Alert office. If a customer pet is exposed, advise the owner to contact their vet right away, share the product label, and call Adam (never promise payment).',
    ],
  },
  {
    id: 'chemical_spill', title: '2. Chemical / Tank Spill',
    steps: [
      'Stop valve/pump; block storm drains or ponds with clay absorbent.',
      'Keep homeowner and pets clear; sweep dry granular into heavy waste bags, never hose to curb.',
      'If any amount reaches water or a storm drain, or leaves the property, call FL State Watch (1-800-320-0519), then Adam. For every spill, call Adam at once and tap Alert office so stops get moved.',
    ],
  },
  {
    id: 'dog_bite_heat', title: '3. Dog Bite / Severe Sting / Heat',
    steps: [
      'Retreat behind fence or truck cab; wash bites/wounds 5+ min or cool heat stress in A/C.',
      'Medical emergency: call 911 right away for breathing trouble, confusion, fainting, or deep bleeding. Use an EpiPen ONLY for a severe allergic reaction (anaphylaxis) from a sting.',
      'Non-emergency work injury: call Adam first, then tap Alert office so stops get moved. Photo the gate or hazard.',
    ],
  },
  {
    id: 'property_damage', title: '4. Property Damage / Plant Burn',
    steps: [
      'Shut irrigation valve or rinse car/glass/plant right away before drying.',
      'Snap 3 photos; note current tank mix, rig rate, and wind/temp.',
      'Stay polite, promise Adam will call today (never quote cash/fault), and alert Adam & office.',
    ],
  },
  {
    id: 'hostile_customer', title: '5. Hostile or Upset Customer',
    steps: [
      'Stop applying, lower voice, and step back to the public street or truck.',
      'Show your technician ID card cleanly if legally asked.',
      'Call 911 if threatened; otherwise alert Adam & Virginia and log exact quotes.',
    ],
  },
  {
    id: 'vehicle_crash', title: '6. Vehicle Crash / Rig Breakdown',
    steps: [
      'Turn on hazards, place cone behind truck, and verify all tank valves are shut tight.',
      'Call 911 if there is an injury, tow needed, or blocked lane; photo plates and never admit fault.',
      'Insurance card is in the glovebox, and in the portal: Schedule, Truck, Insurance. Call Adam at once, then tap Alert office so remaining stops get moved.',
    ],
  },
]);

const isAppleDevice = () => typeof navigator !== 'undefined' && /iPad|iPhone|iPod|Macintosh/i.test(navigator.userAgent || '');

export const nearestErMapsHref = () => (isAppleDevice()
  ? 'https://maps.apple.com/?q=Emergency+Room'
  : 'https://www.google.com/maps/search/?api=1&query=Emergency+Room');

export function facilityDirectionsHref(address) {
  const clean = String(address || '').trim();
  if (!clean) return nearestErMapsHref();
  const q = encodeURIComponent(clean);
  return isAppleDevice() ? `https://maps.apple.com/?daddr=${q}` : `https://www.google.com/maps/dir/?api=1&destination=${q}`;
}

function vcardEntry(fullName, org, phone, note) {
  const safe = (v) => String(v || '').replace(/[\r\n;]/g, ' ').trim();
  return ['BEGIN:VCARD', 'VERSION:3.0', `FN:${safe(fullName)}`, `ORG:${safe(org)}`, `TEL;TYPE=WORK,VOICE:${safe(phone)}`, note ? `NOTE:${safe(note)}` : null, 'END:VCARD'].filter(Boolean).join('\r\n');
}

export function buildEmergencyVcard({ fieldLeadName = null, fieldLeadPhone = null } = {}) {
  const cards = [
    vcardEntry('Poison Control (Waves)', 'Waves Field Emergency', '+18002221222', '24/7 chemical or eye exposure'),
    vcardEntry('FL State Watch Spill Line (Waves)', 'Waves Field Emergency', '+18003200519', '24/7 Florida chemical spill reporting'),
    vcardEntry('National Response Center (Waves)', 'Waves Field Emergency', '+18004248802', '24/7 federal waterway spill reporting'),
    vcardEntry('Waves Office & Dispatch', 'Waves Pest Control', '+19412975749', 'Office dispatch and work injury support'),
  ];
  const digits = String(fieldLeadPhone || '').replace(/\D/g, '').slice(-10);
  if (fieldLeadName && digits.length === 10) {
    cards.push(vcardEntry(`${fieldLeadName} (Waves Field Lead)`, 'Waves Pest Control', `+1${digits}`, 'Direct emergency escalation'));
  }
  return `${cards.join('\r\n')}\r\n`;
}

export function downloadEmergencyVcard(opts) {
  if (typeof window === 'undefined' || typeof Blob === 'undefined') return;
  const blob = new Blob([buildEmergencyVcard(opts)], { type: 'text/vcard;charset=utf-8' });
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'Waves-Emergency-Contacts.vcf';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
}
