jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const auditor = require('../services/seo/site-auditor');

const audit = async (url, types = ['Organization']) => {
  const html = `<title>Waves</title>${types.map((type) => `<script type="application/ld+json">{"@type":"${type}"}</script>`).join('')}<h1>Waves</h1>`;
  const page = await auditor.auditPage(url, html, 200, 100, null, null, 'service_page', new URL(url).origin);
  return JSON.parse(page.issues).some((issue) => issue.type === 'missing_localbusiness');
};

describe('LocalBusiness schema in the site audit', () => {
  beforeEach(() => jest.spyOn(auditor, 'getPageSpeedScores').mockResolvedValue({}));
  afterEach(() => jest.restoreAllMocks());

  test.each(['bradenton', 'parrish', 'sarasota', 'venice'])('the %s office page needs it', async (city) => {
    expect(await audit(`https://www.wavespestcontrol.com/pest-control-${city}-fl/`)).toBe(true);
    expect(await audit(`https://www.wavespestcontrol.com/pest-control-${city}-fl/`, ['LocalBusiness'])).toBe(false);
  });

  test.each([
    'https://www.wavespestcontrol.com/',
    'https://www.wavespestcontrol.com/pest-control-lakewood-ranch-fl/',
    'https://www.wavespestcontrol.com/lawn-care/',
    'https://sarasotaflpestcontrol.com/pest-control-sarasota-fl/',
  ])('%s does not', async (url) => {
    expect(await audit(url)).toBe(false);
  });
});
