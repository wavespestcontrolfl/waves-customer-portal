const TWILIO_NUMBERS = {
  // ── Location Lines ──────────────────────────────────────────
  // spokenTown / spokenName (here and on the tracking lists below): the press-1
  // prompt speaks these. A spoke site's spokenName is its brand from the astro
  // repo's src/data/domains.json brandName; wavespestcontrol.com entries have none.
  locations: {
    // The 'bradenton' GBP line is branded "Waves Pest Control Lakewood
    // Ranch" on Google but is the Bradenton office (13649 Luxe Ave).
    'bradenton': { number: '+19413187612', formatted: '(941) 318-7612', label: 'Lakewood Ranch GBP — Bradenton office (Pest)', spokenTown: 'Lakewood Ranch' },
    'parrish': { number: '+19412972817', formatted: '(941) 297-2817', label: 'Parrish (Pest)', spokenTown: 'Parrish' },
    'sarasota': { number: '+19412972606', formatted: '(941) 297-2606', label: 'Sarasota (Pest)', spokenTown: 'Sarasota' },
    'venice': { number: '+19412973337', formatted: '(941) 297-3337', label: 'Venice (Pest)', spokenTown: 'Venice' },
  },

  // Main Waves company line (general). Default outbound / caller-ID
  // fallback when a customer has no resolved location. Tied to the
  // Lakewood Ranch (9040 Town Center) mailing address but is the general
  // company number, not a GBP office line.
  mainLine: { number: '+19412975749', formatted: '(941) 297-5749', label: 'Waves Main Line' },

  // Caller ID for INTERNAL alert calls (the new-lead ring to Adam's cell).
  // Never customer-facing. Reads INTERNAL_ALERT_CALLER_ID (E.164) and falls
  // back to the main line when unset or malformed, so behavior is unchanged
  // until the env var is set. Why: the carrier analytics vendors saw the main
  // line dial one destination ~90x/30d, ring to voicemail, and redial within
  // minutes — the exact "robocall pattern" that earned it a Spam Likely label
  // (Twilio support, 2026-09-23). Moving that traffic to a dedicated number
  // isolates the pattern so the main line's reputation can recover.
  // The "Waves Tech" voice line (GATE_TECH_VOICE_LINE): a staff-only number a
  // technician calls from their own cell (routes/twilio-voice-webhook.js
  // POST /tech-voice). Reads TECH_VOICE_NUMBER (E.164) at call time; unset or
  // malformed = no line. It may be the internal alert number (both are staff-
  // only), never a customer line: a number another registry bucket already
  // carries is refused, so a customer can never reach the voice line.
  techVoiceNumber() {
    const raw = String(process.env.TECH_VOICE_NUMBER || '').trim();
    if (!/^\+1\d{10}$/.test(raw)) return null;
    return this._registeredNumbers({ withTechVoice: false }).has(raw) ? null : raw;
  },
  techVoiceLine() {
    const number = this.techVoiceNumber();
    if (!number) return null;
    const d = number.slice(2);
    return { number, formatted: `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`, label: 'Waves Tech voice line' };
  },
  isTechVoiceLine(phoneNumber) {
    const number = this.techVoiceNumber();
    return Boolean(number) && phoneNumber === number;
  },

  internalAlertCallerId() {
    const raw = String(process.env.INTERNAL_ALERT_CALLER_ID || '').trim();
    return /^\+1\d{10}$/.test(raw) ? raw : this.mainLine.number;
  },

  // The env-backed alert line as a fleet entry, or null when the env var is
  // unset / falls back to the main line / already names a registered line
  // (prod 2026-09-23 reuses the dark tech line, which fieldTech already
  // covers). Feeds allNumbers + findByNumber so inbound SMS/voice to the
  // line routes like an office line and the fleet audit does not flag it.
  internalAlertLine() {
    const number = this.internalAlertCallerId();
    if (number === this.mainLine.number) return null;
    if (this._registeredNumbers().has(number)) return null;
    const d = number.slice(2);
    return { number, formatted: `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`, label: 'Internal Alerts — lead ring to Adam' };
  },
  _registeredNumbers({ withTechVoice = true } = {}) {
    return new Set([
      ...(withTechVoice && this.techVoiceNumber() ? [this.techVoiceNumber()] : []),
      ...Object.values(this.locations).map(l => l.number),
      ...this.domainTracking.map(d => d.number),
      ...this.lawnDomainTracking.map(d => d.number),
      ...Object.values(this.paidTracking).map(p => p.number),
      ...Object.values(this.gbpTracking).map(g => g.number),
      this.tracking.vanWrap.number,
      this.tollFree.number,
      ...this.fieldTech.map(t => t.number),
      ...this.unassigned.map(u => u.number),
    ]);
  },

  // ── Pest Control Domain Tracking ────────────────────────────
  domainTracking: [
    { number: '+19412975749', formatted: '(941) 297-5749', domain: 'wavespestcontrol.com', area: 'General', location: 'bradenton', page: 'main site' },
    { number: '+19413187612', formatted: '(941) 318-7612', domain: 'wavespestcontrol.com', area: 'Bradenton', location: 'bradenton', page: '/pest-control-bradenton-fl/' },
    { number: '+19412972606', formatted: '(941) 297-2606', domain: 'wavespestcontrol.com', area: 'Sarasota', location: 'sarasota', page: '/pest-control-sarasota-fl/' },
    { number: '+19412838194', formatted: '(941) 283-8194', domain: 'bradentonflexterminator.com', area: 'Bradenton', location: 'bradenton', spokenName: 'Bradenton Exterminator' },
    { number: '+19413265011', formatted: '(941) 326-5011', domain: 'bradentonflpestcontrol.com', area: 'Bradenton', location: 'bradenton', spokenName: 'Bradenton Pest Control' },
    { number: '+19412972671', formatted: '(941) 297-2671', domain: 'sarasotaflpestcontrol.com', area: 'Sarasota', location: 'sarasota', spokenName: 'Sarasota Pest Control' },
    { number: '+19412135203', formatted: '(941) 213-5203', domain: 'palmettoexterminator.com', area: 'Palmetto', location: 'parrish', spokenName: 'Palmetto Exterminator' },
    { number: '+19412943355', formatted: '(941) 294-3355', domain: 'palmettoflpestcontrol.com', area: 'Palmetto', location: 'parrish', spokenName: 'Palmetto Pest Control' },
    { number: '+19419098995', formatted: '(941) 909-8995', domain: 'parrishexterminator.com', area: 'Parrish', location: 'parrish', spokenName: 'Parrish Exterminator' },
    { number: '+19412535279', formatted: '(941) 253-5279', domain: 'parrishpestcontrol.com', area: 'Parrish', location: 'parrish', spokenName: 'Parrish Pest Control' },
    { number: '+19413187765', formatted: '(941) 318-7765', domain: 'sarasotaflexterminator.com', area: 'Sarasota', location: 'sarasota', spokenName: 'Sarasota Exterminator' },
    { number: '+19412998937', formatted: '(941) 299-8937', domain: 'veniceexterminator.com', area: 'Venice', location: 'venice', spokenName: 'Venice Exterminator' },
    { number: '+19412411388', formatted: '(941) 241-1388', domain: 'veniceflpestcontrol.com', area: 'Venice', location: 'venice', spokenName: 'Venice Pest Control' },
    { number: '+19412589109', formatted: '(941) 258-9109', domain: 'northportflpestcontrol.com', area: 'North Port / Port Charlotte', location: 'venice', spokenName: 'North Port Pest Control' },
    { number: '+19412402066', formatted: '(941) 240-2066', domain: 'wavespestcontrol.com', area: 'North Port', location: 'venice', page: '/pest-control-north-port-fl/' },
    // Website-only line (2026-11-19): the hub site swaps it in for visitors on
    // pages that show the main line. It is NOT shared: not a GBP phone, not on
    // citations or invoices, never a default caller ID (getOutboundNumber).
    // Automated replies ride the line the caller dialed (missed-call text-back,
    // booking-link text, voicemail text), so this line only ever reaches
    // someone who dialed it from the website, and a call to it still proves a
    // website visit.
    // Kept AFTER the main-line entry on purpose: the main line stays the first
    // wavespestcontrol.com entry, and every lookup here is by number, never by
    // domain. Explicit label: the missed-call alert otherwise names it
    // "Bradenton website (Pest)". `page` is the landing page URL: the April
    // seed (20260401000096) copies it into lead_sources.landing_page_url on a
    // fresh database, and production's row (20261119120000) has the same URL.
    { number: '+19412542617', formatted: '(941) 254-2617', domain: 'wavespestcontrol.com', area: 'General', location: 'bradenton', page: 'https://wavespestcontrol.com', label: 'Main site web-only line' },
  ],

  // ── Lawn Care Domain Tracking ───────────────────────────────
  lawnDomainTracking: [
    { number: '+19413041850', formatted: '(941) 304-1850', domain: 'bradentonfllawncare.com', area: 'Bradenton', location: 'bradenton', spokenName: 'Bradenton Lawn Care' },
    { number: '+19412691692', formatted: '(941) 269-1692', domain: 'sarasotafllawncare.com', area: 'Sarasota', location: 'sarasota', spokenName: 'Sarasota Lawn Care' },
    { number: '+19412077456', formatted: '(941) 207-7456', domain: 'parrishfllawncare.com', area: 'Parrish', location: 'parrish', spokenName: 'Parrish Lawn Care' },
    { number: '+19414131227', formatted: '(941) 413-1227', domain: 'venicelawncare.com', area: 'Venice', location: 'venice', spokenName: 'Venice Lawn Care' },
    { number: '+19412413824', formatted: '(941) 241-3824', domain: 'waveslawncare.com', area: 'General', location: 'bradenton', spokenName: 'Waves Lawn Care' },
  ],

  // ── Other ───────────────────────────────────────────────────
  tracking: {
    vanWrap: { number: '+19412412459', formatted: '(941) 241-2459', label: 'Van Tracking Number' },
  },

  tollFree: { number: '+18559260203', formatted: '(855) 926-0203', label: 'Customer Chat' },

  // ── Paid Campaign Tracking ───────────────────────────────────
  // `source` is the canonical lead source (matches lead_sources.source_type
  // + determineLeadSource), so each paid number is attributed to its own
  // platform — not lumped together as google_ads.
  paidTracking: {
    googleAdsPest: {
      number: '+19412691697',
      formatted: '(941) 269-1697',
      label: 'Google Ads — Pest',
      location: 'bradenton',
      source: 'google_ads',
    },
    facebookAdsPest: {
      number: '+19418775491',
      formatted: '(941) 877-5491',
      label: 'Facebook Ads — Pest',
      location: 'bradenton',
      source: 'facebook',
    },
  },

  // ── GBP Call Tracking ────────────────────────────────────────
  // One dedicated number per Google Business Profile, wired to the GBP
  // "Call" button (set as the profile's primary number). Lets us tell a
  // GBP-sourced call apart from an organic city-page (website) call, which
  // the shared location number cannot. The website + citations stay on the
  // real location number (the NAP anchor Google checks against citations) —
  // untouched. All route to /voice, so every GBP call lands in call_log
  // stamped location='GBP — <City>' / numberType='gbp_tracking'.
  gbpTracking: {
    bradenton: { number: '+19413521572', formatted: '(941) 352-1572', label: 'GBP — Bradenton', location: 'bradenton', area: 'Bradenton', spokenTown: 'Bradenton' },
    parrish: { number: '+19413840224', formatted: '(941) 384-0224', label: 'GBP — Parrish', location: 'parrish', area: 'Parrish', spokenTown: 'Parrish' },
    sarasota: { number: '+19414910407', formatted: '(941) 491-0407', label: 'GBP — Sarasota', location: 'sarasota', area: 'Sarasota', spokenTown: 'Sarasota' },
    venice: { number: '+19414774880', formatted: '(941) 477-4880', label: 'GBP — Venice', location: 'venice', area: 'Venice', spokenTown: 'Venice' },
  },

  // ── Field Tech Lines ────────────────────────────────────────
  // One dedicated line per field technician (Field Team Program, Phase 0
  // item 3). Which technician answers on a line lives in
  // `technicians.twilio_number` (Team tab), not here — the registry only
  // says the number is ours and what kind it is. Dark until GATE_TECH_LINES
  // is on: findByNumber then reports the line exactly like an unassigned
  // number (office semantics), so nothing is dropped while the lane is off.
  fieldTech: [
    { number: '+19413529161', formatted: '(941) 352-9161', label: 'Tech line 1' },
  ],

  // ── Unassigned ──────────────────────────────────────────────
  unassigned: [],

  // ── Helpers ─────────────────────────────────────────────────

  get portalNumbers() {
    const nums = Object.values(this.locations).map(l => l.number);
    this.domainTracking.forEach(d => nums.push(d.number));
    this.lawnDomainTracking.forEach(d => nums.push(d.number));
    Object.values(this.gbpTracking).forEach(g => nums.push(g.number));
    nums.push(this.tracking.vanWrap.number);
    nums.push(this.tollFree.number);
    return [...new Set(nums)];
  },

  get allNumbers() {
    return [
      ...Object.entries(this.locations).map(([id, l]) => ({ ...l, type: 'location', locationId: id })),
      ...this.domainTracking.map(d => ({ ...d, type: 'pest_domain' })),
      ...this.lawnDomainTracking.map(d => ({ ...d, type: 'lawn_domain' })),
      ...Object.entries(this.paidTracking).map(([id, p]) => ({ ...p, type: p.source, trackingId: id })),
      ...Object.entries(this.gbpTracking).map(([id, g]) => ({ ...g, type: 'gbp_tracking', locationId: g.location, gbpProfileId: id })),
      { ...this.tracking.vanWrap, type: 'van_tracking' },
      { ...this.tollFree, type: 'customer_chat' },
      ...this.fieldTech.map(t => ({ ...t, type: 'tech_line' })),
      ...this.unassigned.map(u => ({ ...u, type: 'unassigned', label: 'Unassigned' })),
      ...(this.internalAlertLine() ? [{ ...this.internalAlertLine(), type: 'internal_alert' }] : []),
      ...(this.techVoiceLine() ? [{ ...this.techVoiceLine(), type: 'tech_voice' }] : []),
    ];
  },

  // True when the number is one of OUR own lines (any location / tracking / paid /
  // GBP / van / toll-free / main). Matches on the last 10 digits so E.164, 11-digit,
  // and formatted variants all resolve. Used to reject a Waves number that shows up
  // as an inbound caller — a call-forwarding artifact, never a real customer — so we
  // don't key a lead/customer on it. Set is built once and cached.
  _ownedLast10: null,
  isOwnedNumber(phoneNumber) {
    const digits = String(phoneNumber == null ? '' : phoneNumber).replace(/\D/g, '');
    const last10 = digits.slice(-10);
    if (last10.length !== 10) return false;
    if (!this._ownedLast10) {
      const set = new Set();
      for (const n of this.allNumbers) {
        const d = String(n.number || '').replace(/\D/g, '').slice(-10);
        if (d.length === 10) set.add(d);
      }
      const main = String(this.mainLine.number || '').replace(/\D/g, '').slice(-10);
      if (main.length === 10) set.add(main);
      const alert = this.internalAlertCallerId().replace(/\D/g, '').slice(-10);
      if (alert.length === 10) set.add(alert);
      this._ownedLast10 = set;
    }
    return this._ownedLast10.has(last10);
  },

  // Staff cell / forward numbers the inbound <Dial> simul-rings for call
  // forwarding. These are NOT Twilio lines, but they ARE internal: on a forwarded
  // leg Twilio can report a staff number as From OR To, and we must never key a
  // customer/lead on a CSR's personal cell. Env-driven — mirrors the exact forward
  // config in twilio-voice-webhook.js: WAVES_FALLBACK_FORWARD_NUMBERS, the named
  // staff env fallbacks, and the WAVES_CSR_NUMBER_MAP keys. Re-read on each call
  // (env is static in prod; deliberately NOT cached so tests can vary env per case).
  // Every configured staff forward / CSR number as written in the env, handed to `add` one at a time.
  eachStaffForwardRaw(add) {
    String(process.env.WAVES_FALLBACK_FORWARD_NUMBERS || '').split(',').forEach((raw) => add(raw));
    [
      process.env.OWNER_PHONE,
      process.env.ADAM_PHONE,
      process.env.VIRGINIA_PHONE,
      process.env.OFFICE_MANAGER_PHONE,
      process.env.WAVES_OFFICE_MANAGER_PHONE,
    ].forEach((raw) => add(raw));
    // WAVES_CSR_NUMBER_MAP entries are "<number>:<name>" — the key is the number. `add` also gets the entry's
    // trimmed name: '' when the entry has none (a bare number, or nothing after the colon). The call router reads
    // only an entry with both (getCsrNumberMap), so a caller that must agree with it can tell the two apart.
    String(process.env.WAVES_CSR_NUMBER_MAP || '').split(',').forEach((pair) => {
      const p = pair.trim();
      if (!p) return;
      const idx = p.lastIndexOf(':');
      add(idx > 0 ? p.slice(0, idx) : p, idx > 0 ? p.slice(idx + 1).trim() : '');
    });
  },

  staffForwardLast10() {
    const set = new Set();
    this.eachStaffForwardRaw((raw) => {
      const d = String(raw == null ? '' : raw).replace(/\D/g, '').slice(-10);
      if (d.length === 10) set.add(d);
    });
    return set;
  },

  isStaffForwardNumber(phoneNumber) {
    const digits = String(phoneNumber == null ? '' : phoneNumber).replace(/\D/g, '');
    const last10 = digits.slice(-10);
    if (last10.length !== 10) return false;
    return this.staffForwardLast10().has(last10);
  },

  // One configured staff number as ONE unambiguous E.164 string, or null. Two spellings count: an explicit
  // international number ("+" first, then the whole number) and a plain US / Canada number (ten digits, or eleven
  // starting with 1). Spaces, dots, dashes and parentheses are formatting. Anything else is refused, never guessed
  // at: a country code written without its "+" ("4419415550142" must not become +1 941 555 0142), an extension or any
  // letter ("941-555-0142 x12" must not become another number's last ten digits), two numbers in one entry.
  staffNumberE164(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text || /[^\d+().\-\s]/.test(text) || text.lastIndexOf('+') > 0) return null;
    const digits = text.replace(/\D/g, '');
    const nanp = /^1[2-9]\d{2}[2-9]\d{6}$/;
    if (text.startsWith('+')) {
      if (digits.startsWith('1')) return nanp.test(digits) ? `+${digits}` : null;
      return /^[2-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
    }
    if (digits.length === 10) return nanp.test(`1${digits}`) ? `+1${digits}` : null;
    return digits.length === 11 && nanp.test(digits) ? `+${digits}` : null;
  },

  // The WHOLE number matches a configured staff number, for a decision the last-ten-digit match above is too loose for
  // (a foreign number can end in a staff number's ten digits). Both sides are strict: the caller's number must already
  // be E.164 as Twilio posts a phone caller and is compared as is, never normalized; a configured number counts only
  // when staffNumberE164 can read it without guessing.
  isStaffForwardE164(phoneNumber) {
    const caller = typeof phoneNumber === 'string' ? phoneNumber : '';
    if (!/^\+[1-9]\d{7,14}$/.test(caller)) return false;
    let match = false;
    this.eachStaffForwardRaw((raw, csrName) => {
      // A CSR map entry the call router ignores (no name) names nobody here either: a stale or half-typed entry
      // must not make its number a staff phone.
      if (csrName === '') return;
      if (this.staffNumberE164(raw) === caller) match = true;
    });
    return match;
  },

  // Internal = one of our Twilio lines OR a staff forward / CSR cell. An internal
  // number is never a real external customer contact — on a forwarding leg Twilio
  // can surface either as From/To, so we must not key a lead/customer on it.
  isInternalNumber(phoneNumber) {
    return this.isOwnedNumber(phoneNumber) || this.isStaffForwardNumber(phoneNumber);
  },

  // True for a registry tech line REGARDLESS of GATE_TECH_LINES. Automated
  // senders that reuse "the line the customer reached" as their From must
  // never pick a tech line (owner ruling: automated texts stay on the
  // location lines) — even while the gate is off and findByNumber reports
  // the line with office semantics.
  isTechLine(phoneNumber) {
    return this.fieldTech.some((t) => t.number === phoneNumber);
  },

  // Non-customer-facing line types excluded from default inbound text ringing.
  // Every customer-facing line (locations, GBP, domain/van tracking, paid ad
  // tracking such as google_ads / facebook, and any future paidTracking source)
  // rings by default unless excluded here (owner ruling 2026-12-06).
  EXCLUDED_INBOUND_RING_TYPES: new Set(['tech_voice', 'internal_alert', 'unassigned', 'customer_chat']),

  isCustomerFacingSmsLine(numberConfig, phoneNumber) {
    if (!numberConfig?.type || this.EXCLUDED_INBOUND_RING_TYPES.has(numberConfig.type)) return false;
    if (this.tollFree?.number === phoneNumber) return false;
    if (this.isTechVoiceLine(phoneNumber)) return false;
    if (this.internalAlertLine()?.number === phoneNumber) return false;
    if (Array.isArray(this.unassigned) && this.unassigned.some((u) => u.number === phoneNumber)) return false;
    return true;
  },

  // Website tracking entries carry no label, and the voice/SMS webhooks stamp
  // `location: numberConfig.label || 'unknown'`, so every website call was
  // logged as 'unknown' and its missed-call alert showed no line. Name the
  // office the site routes to; the domain itself stays in metadata.domain.
  // Kept short: the missed-call alert cuts the line at 26 characters.
  _websiteLabel(entry, line) {
    if (entry.label) return entry.label;
    if (entry.number === this.mainLine.number) return this.mainLine.label;
    const { WAVES_LOCATIONS } = require('./locations');
    const office = WAVES_LOCATIONS.find((l) => l.id === entry.location)?.name || entry.area;
    return office ? `${office} website (${line})` : `Website (${line})`;
  },

  findByNumber(phoneNumber) {
    // The staff-only voice line first: never office semantics.
    if (this.isTechVoiceLine(phoneNumber)) return { ...this.techVoiceLine(), type: 'tech_voice' };
    // Location lines
    for (const [locId, loc] of Object.entries(this.locations)) {
      if (loc.number === phoneNumber) return { ...loc, type: 'location', locationId: locId };
    }
    // Pest domain tracking
    const domain = this.domainTracking.find(d => d.number === phoneNumber);
    if (domain) return { ...domain, label: this._websiteLabel(domain, 'Pest'), type: 'domain_tracking', locationId: domain.location };
    // Lawn domain tracking
    const lawn = this.lawnDomainTracking.find(d => d.number === phoneNumber);
    if (lawn) return { ...lawn, label: this._websiteLabel(lawn, 'Lawn'), type: 'domain_tracking', locationId: lawn.location };
    // Paid campaign tracking
    for (const [id, paid] of Object.entries(this.paidTracking)) {
      if (paid.number === phoneNumber) return { ...paid, type: paid.source, trackingId: id, locationId: paid.location };
    }
    // GBP call tracking
    for (const [id, gbp] of Object.entries(this.gbpTracking)) {
      if (gbp.number === phoneNumber) return { ...gbp, type: 'gbp_tracking', locationId: gbp.location, gbpProfileId: id };
    }
    // Van wrap
    if (this.tracking.vanWrap.number === phoneNumber) return { ...this.tracking.vanWrap, type: 'van_tracking' };
    // Toll-free / customer chat
    if (this.tollFree.number === phoneNumber) return { ...this.tollFree, type: 'location', locationId: 'bradenton' };
    // Field tech line — gate off = unassigned semantics (see fieldTech above).
    const techLine = this.fieldTech.find(t => t.number === phoneNumber);
    if (techLine) {
      const { gateEnvValue } = require('./feature-gates');
      return { ...techLine, type: gateEnvValue('GATE_TECH_LINES') ? 'tech_line' : 'location', locationId: 'bradenton' };
    }
    // Unassigned — still handle
    const unassigned = this.unassigned.find(u => u.number === phoneNumber);
    if (unassigned) return { ...unassigned, type: 'location', locationId: 'bradenton' };
    // Env-backed internal alert line — office semantics, like unassigned.
    const alert = this.internalAlertLine();
    if (alert && alert.number === phoneNumber) return { ...alert, type: 'location', locationId: 'bradenton' };
    return null;
  },

  getOutboundNumber(customerLocationId) {
    return this.locations[customerLocationId]?.number || this.mainLine.number;
  },

  // Returns the CANONICAL channel key (the same namespace the web classifier
  // determineLeadSource, ad_service_attribution, and formatSourceName use) so a
  // call-sourced customers.lead_source matches a web-sourced one for the same
  // channel — no google_business vs google_business_profile / hub-vs-spoke splits.
  //   hub (wavespestcontrol.com) → waves_website ; spoke domains → domain_website
  //   GBP → google_business ; van → van_wrap ; office/location lines → waves_website
  //   paid numbers keep their platform key (google_ads / facebook).
  getLeadSourceFromNumber(phoneNumber) {
    const domain = this.domainTracking.find(d => d.number === phoneNumber)
      || this.lawnDomainTracking.find(d => d.number === phoneNumber);
    if (domain) {
      const isHub = /(^|\.)wavespestcontrol\.com$/i.test(String(domain.domain || '').trim().toLowerCase());
      return { source: isHub ? 'waves_website' : 'domain_website', domain: domain.domain, area: domain.area };
    }
    for (const [, paid] of Object.entries(this.paidTracking)) {
      if (paid.number === phoneNumber) return { source: paid.source, domain: null, area: paid.label };
    }
    for (const [, gbp] of Object.entries(this.gbpTracking)) {
      if (gbp.number === phoneNumber) return { source: 'google_business', domain: null, area: gbp.area };
    }
    if (this.tracking.vanWrap.number === phoneNumber) return { source: 'van_wrap', domain: null, area: null };
    // Office/location direct lines are the hub's NAP numbers → waves_website.
    for (const [, loc] of Object.entries(this.locations)) {
      if (loc.number === phoneNumber) return { source: 'waves_website', domain: null, area: loc.label };
    }
    return { source: 'unknown', domain: null, area: null };
  },
};

module.exports = TWILIO_NUMBERS;
