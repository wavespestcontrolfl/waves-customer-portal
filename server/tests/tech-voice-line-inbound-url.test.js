/**
 * The Waves Tech voice line answers on /tech-voice; /voice refuses its calls. The command that sets every number's
 * voice URL must never move it, and both audits must expect its own URL. Fake Twilio client: no network.
 */
const mockClient = { incomingPhoneNumbers: jest.fn() };
jest.mock('twilio', () => jest.fn(() => mockClient));

const TECH = '+19415550142';
const MAIN = '+19412975749';
const APP_URL = 'https://portal.test/api/webhooks/twilio/voice';
const TECH_URL = 'https://portal.test/api/webhooks/twilio/tech-voice';
const envBefore = { ...process.env };
const argvBefore = process.argv;
let update;
let log;

function load(script, args) {
  process.argv = ['node', script, ...args];
  jest.resetModules();
  return require(`../../scripts/twilio/${script}`);
}

function ownNumbers(urls = {}) {
  const numbers = require('../config/twilio-numbers').allNumbers.map((item) => item.number);
  expect(numbers).toContain(TECH);
  mockClient.incomingPhoneNumbers.list = jest.fn(async () => [...new Set(numbers)].map((phoneNumber) => (
    { sid: `PN${phoneNumber}`, phoneNumber, voiceUrl: urls[phoneNumber] || 'https://old.test/' })));
}

beforeEach(() => {
  Object.assign(process.env, {
    TWILIO_ACCOUNT_SID: 'ACfake', TWILIO_AUTH_TOKEN: 'fake', TECH_VOICE_NUMBER: TECH, TWILIO_EXPECTED_APP_VOICE_URL: APP_URL,
  });
  update = jest.fn(async () => ({}));
  mockClient.incomingPhoneNumbers.mockReset().mockImplementation((sid) => ({ update: (body) => update(sid, body) }));
  log = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  process.argv = argvBefore;
  for (const key of Object.keys(process.env)) if (!(key in envBefore)) delete process.env[key];
  Object.assign(process.env, envBefore);
});

test.each(['app', 'studio'])('an all-numbers apply in %s mode moves the other lines, leaves the tech line and says so', async (mode) => {
  const { main } = load('set-inbound-voice-url.js', [`--mode=${mode}`, '--apply']);
  ownNumbers({ [TECH]: TECH_URL });
  await main();
  const moved = update.mock.calls.map(([sid]) => sid);
  expect(moved).toContain(`PN${MAIN}`);
  expect(moved).not.toContain(`PN${TECH}`);
  const printed = log.mock.calls[0][0];
  expect(JSON.parse(printed)).toMatchObject({ missing: [], leftOut: [{ number: '+1941***0142', reason: expect.stringContaining('Waves Tech voice line') }] });
  expect(printed).not.toContain(TECH);
});

test.each(['app', 'studio'])('naming the tech line in %s mode is refused before Twilio is asked anything', async (mode) => {
  const { main } = load('set-inbound-voice-url.js', [`--mode=${mode}`, `--number=${TECH}`, '--apply']);
  ownNumbers();
  await expect(main()).rejects.toThrow(/\+1941\*\*\*0142 is the Waves Tech voice line.*\/tech-voice/);
  expect(mockClient.incomingPhoneNumbers.list).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test.each(['app', 'studio'])('the audit in %s mode expects the tech line on its own webhook, and nowhere else', async (mode) => {
  const { auditTwilio } = load('audit-inbound-routing.js', [`--mode=${mode}`]);
  mockClient.studio = { v2: { flows: () => ({ fetch: async () => ({ definition: {} }) }) } };
  mockClient.calls = { page: async () => ({ instances: [] }) };
  const techDrift = async (voiceUrl) => {
    ownNumbers({ [TECH]: voiceUrl });
    return (await auditTwilio()).numbers.drift.filter((row) => row.number === '+1941***0142');
  };
  expect(await techDrift(TECH_URL)).toEqual([]);
  expect(await techDrift(APP_URL)).toEqual([{ number: '+1941***0142', voiceUrl: APP_URL }]);
});

test('the number audit checks the tech line against its own webhook, and every other line against /voice', () => {
  jest.resetModules();
  const { APP_ROUTING, TECH_VOICE_ROUTING } = require('../../scripts/twilio/routing-contract');
  const { auditRouting } = require('../../ops/agents/twilio-number-audit');
  const line = (phoneNumber, routing) => ({ phoneNumber, friendlyName: 'x', capabilities: { voice: true, sms: true }, ...routing });
  const drift = (...numbers) => auditRouting(numbers, null, new Set()).filter((defect) => defect.includes('routing drift'));
  // As set up at go-live: the fallback is the line's own reject page.
  const techLine = line(TECH, { ...TECH_VOICE_ROUTING, voiceFallbackUrl: 'https://handler.twilio.com/twiml/EHfake' });
  expect(techLine.voiceUrl).toBe(TECH_URL);
  expect(drift(techLine, line(MAIN, APP_ROUTING))).toEqual([]);
  expect(drift(line(TECH, APP_ROUTING))).toEqual([expect.stringMatching(/^\+19415550142.*voiceUrl=.*\/voice \(expected .*\/tech-voice\)$/)]);
  expect(drift(line(MAIN, { ...APP_ROUTING, voiceUrl: TECH_URL }))).toHaveLength(1);
});
