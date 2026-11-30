const {
  applySensitiveSpaHeaders,
  isServiceOutlinePath,
  isLawnReportPath,
  isPestReportPath,
  isServiceReportPath,
  isEstimatePath,
  isMailHomePath,
  isSecureCardPath,
  isPriceChangeNoticePath,
  isContractPath,
  isAppointmentPath,
  isCareersInterviewPath,
  isCareersOfferPath,
  isInspectionPath,
  isMovingPath,
} = require('../utils/sensitive-spa-headers');

const VALID_TOKEN = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const LAWN_TOKEN = '0123456789abcdef0123456789abcdef';
const REPORT_TOKEN = '0123456789abcdef0123456789abcdef';
const ESTIMATE_TOKEN = '0123456789abcdef0123456789abcdef';

function mockResponse() {
  return { set: jest.fn() };
}

describe('sensitive SPA document headers', () => {
  // Codex #4737 r16 P2: a percent-encoded consultation token still gets the
  // privacy headers.
  test('protects the consultation page, including a percent-encoded token', () => {
    for (const path of [
      '/inspection/5b8d1c9e-4a2f-4b6e-9c3d-8e7f6a5b4c3d.1790000000.abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      '/inspection/5b8d1c9e-4a2f-4b6e-9c3d-8e7f6a5b4c3d%2E1790000000%2Eabcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      '/inspection/anything',
    ]) {
      expect(isInspectionPath(path)).toBe(true);
      const res = mockResponse();
      applySensitiveSpaHeaders(path, res);
      expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    }
    expect(isInspectionPath('/inspections')).toBe(false);
  });

  test('protects issued combined visit summary documents', () => {
    const path = `/visit/${'a'.repeat(64)}`;
    const res = mockResponse();
    expect(isServiceReportPath(path)).toBe(true);
    applySensitiveSpaHeaders(path, res);
    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });
  test('marks service outline token pages noindex and no-referrer', () => {
    const res = mockResponse();

    applySensitiveSpaHeaders(`/service-outlines/${VALID_TOKEN}`, res);

    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
  });

  test('marks the portal home, login, and booking pages noindex only', () => {
    for (const path of ['/', '/login', '/login/', '/LOGIN', '/%6Cogin', '/login//', '/book', '/book/', '/BOOK', '/%62ook', '/book//']) {
      const res = mockResponse();
      applySensitiveSpaHeaders(path, res);
      expect(res.set).toHaveBeenCalledTimes(1);
      expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex');
    }
    for (const path of ['/booking-help', '/login-help', '/loginx']) {
      const res = mockResponse();
      applySensitiveSpaHeaders(path, res);
      expect(res.set).not.toHaveBeenCalled();
    }
  });

  test('does not apply service outline privacy headers to unrelated SPA pages', () => {
    const res = mockResponse();

    applySensitiveSpaHeaders('/dashboard', res);

    expect(res.set).not.toHaveBeenCalled();
  });

  test('recognizes only full service outline token document paths', () => {
    expect(isServiceOutlinePath(`/service-outlines/${VALID_TOKEN}`)).toBe(true);
    expect(isServiceOutlinePath(`/service-outlines/${VALID_TOKEN}/`)).toBe(true);
    expect(isServiceOutlinePath('/service-outlines/not-a-real-token')).toBe(false);
    expect(isServiceOutlinePath('/api/service-outlines/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false);
  });

  test('marks lawn-report token pages noindex, no-referrer, and no-store', () => {
    const res = mockResponse();

    applySensitiveSpaHeaders(`/lawn-report/${LAWN_TOKEN}`, res);

    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  test('marks careers interview token pages noindex, no-referrer, and no-store', () => {
    const res = mockResponse();
    applySensitiveSpaHeaders(`/careers/interview/${'a'.repeat(64)}`, res);
    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  test('matches every path the interview route opens, and no other (parity with offer)', () => {
    expect(isCareersInterviewPath(`/careers/interview/${'a'.repeat(64)}`)).toBe(true);
    expect(isCareersInterviewPath(`/careers/interview/${'a'.repeat(64)}/`)).toBe(true);
    expect(isCareersInterviewPath(`/Careers/Interview/${'A'.repeat(64)}//`)).toBe(true);
    expect(isCareersInterviewPath(`/careers/%69nterview/${'a'.repeat(64)}`)).toBe(true);
    expect(isCareersInterviewPath('/careers/interview/not-a-token')).toBe(true);
    expect(isCareersInterviewPath('/careers/interview/')).toBe(false);
    expect(isCareersInterviewPath('/careers/interview/a/b')).toBe(false);
    expect(isCareersInterviewPath('/careers')).toBe(false);
  });

  // The client route /careers/offer/:token (react-router 6) decodes each segment and ignores case and extra trailing
  // slashes, for any token. Every document path that opens the page must get the headers, not only the canonical one.
  test.each([
    `/careers/offer/${'a'.repeat(64)}`,
    `/Careers/Offer/${'a'.repeat(64)}`,
    `/CAREERS/OFFER/${'a'.repeat(64)}/`,
    `/careers/%6Fffer/${'a'.repeat(64)}`, // %6F = o
    `/careers/offer/%61${'a'.repeat(63)}`,
    `/careers/offer/${'a'.repeat(64)}//`,
  ])('marks the job-offer document %s noindex, no-referrer and no-store', (path) => {
    const res = mockResponse();
    applySensitiveSpaHeaders(path, res);
    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  test('matches every path the offer route opens, and no other', () => {
    expect(isCareersOfferPath(`/careers/offer/${'A'.repeat(64)}`)).toBe(true);
    expect(isCareersOfferPath('/careers/offer/not-a-token')).toBe(true); // the page opens and shows not-valid
    expect(isCareersOfferPath('/careers/offer/a%2Fb')).toBe(true); // an encoded slash stays inside the token
    expect(isCareersOfferPath('/careers/offer/%E0%A4%A')).toBe(true); // malformed: matched as written, as the router does
    expect(isCareersOfferPath('/careers/offer/')).toBe(false);
    expect(isCareersOfferPath('/careers/offer/a/b')).toBe(false);
    expect(isCareersOfferPath('/careers/offers/a')).toBe(false);
    expect(isCareersOfferPath('/careers')).toBe(false);
    expect(isCareersOfferPath(`/api/public/careers/offer/${'a'.repeat(64)}`)).toBe(false);
  });

  test('recognizes only full lawn-report 32-hex token document paths', () => {
    expect(isLawnReportPath(`/lawn-report/${LAWN_TOKEN}`)).toBe(true);
    expect(isLawnReportPath(`/lawn-report/${LAWN_TOKEN}/`)).toBe(true);
    expect(isLawnReportPath('/lawn-report/not-a-real-token')).toBe(false);
    expect(isLawnReportPath('/api/public/lawn-diagnostic/0123456789abcdef0123456789abcdef')).toBe(false);
  });

  test('marks pest-report token pages noindex, no-referrer, and no-store', () => {
    const res = mockResponse();

    applySensitiveSpaHeaders(`/pest-report/${LAWN_TOKEN}`, res);

    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(isPestReportPath(`/pest-report/${LAWN_TOKEN}`)).toBe(true);
    expect(isPestReportPath('/pest-report/not-a-real-token')).toBe(false);
  });

  test('marks customer + project post-service report shells noindex, no-referrer, no-store', () => {
    for (const reportPath of [`/report/${REPORT_TOKEN}`, '/report/project/van-lee-0123456789ab']) {
      const res = mockResponse();
      applySensitiveSpaHeaders(reportPath, res);
      expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
      expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
      expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    }
  });

  test('recognizes the post-service report shells but not the API or unrelated paths', () => {
    expect(isServiceReportPath(`/report/${REPORT_TOKEN}`)).toBe(true);
    expect(isServiceReportPath(`/report/${REPORT_TOKEN}/`)).toBe(true);
    expect(isServiceReportPath('/report/project/van-lee-0123456789ab')).toBe(true);
    expect(isServiceReportPath('/report/project/van-lee-2-0123456789ab')).toBe(true);
    expect(isServiceReportPath(`/report/inspector/${'a'.repeat(64)}`)).toBe(true);
    expect(isServiceReportPath(`/report/inspector/${'a'.repeat(64)}/`)).toBe(true);
    expect(isServiceReportPath('/report/inspector/revoked-or-bad-token')).toBe(true);
    expect(isServiceReportPath('/report/not-a-real-token')).toBe(false);
    expect(isServiceReportPath('/api/reports/0123456789abcdef0123456789abcdef')).toBe(false);
    expect(isServiceReportPath('/reports')).toBe(false);

    const inspectorRes = mockResponse();
    applySensitiveSpaHeaders(`/report/inspector/${'a'.repeat(64)}`, inspectorRes);
    expect(inspectorRes.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(inspectorRes.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(inspectorRes.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  test('marks customer estimate token pages (hex and slug-style) noindex, no-referrer, no-store', () => {
    for (const tokenPath of [`/estimate/${ESTIMATE_TOKEN}`, '/estimate/john-smith-a1b2c3d4']) {
      const res = mockResponse();
      applySensitiveSpaHeaders(tokenPath, res);
      expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
      expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
      expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    }
  });

  test('noindexes any estimate token (hex or slug-style) but leaves marketing service slugs indexable', () => {
    // Tokens come in two shapes: 32-hex (randomBytes(16), admin) and slug-style
    // `${nameSlug}-${shortId}` (SMS/lead intake). Both must be noindex'd.
    expect(isEstimatePath(`/estimate/${ESTIMATE_TOKEN}`)).toBe(true);
    expect(isEstimatePath(`/estimate/${ESTIMATE_TOKEN}/`)).toBe(true);
    expect(isEstimatePath('/estimate/jane-doe-9f8e7d6c')).toBe(true);
    expect(isEstimatePath('/estimate/lead-00112233')).toBe(true);
    // Known public marketing service-slug paths redirect before the SPA privacy middleware.
    expect(isEstimatePath('/estimate/mosquito')).toBe(false);
    expect(isEstimatePath('/estimate/termite')).toBe(false);
    expect(isEstimatePath('/estimate/bed-bug')).toBe(false);
    expect(isEstimatePath('/estimate/top-dressing')).toBe(false);
    // The estimate's assessment booking page carries the same bearer token.
    expect(isEstimatePath(`/estimate/${ESTIMATE_TOKEN}/assessment`)).toBe(true);
    expect(isEstimatePath('/estimate/jane-doe-9f8e7d6c/assessment/')).toBe(true);
    expect(isEstimatePath(`/estimate/${ESTIMATE_TOKEN}/Assessment`)).toBe(true);
    const res = mockResponse();
    applySensitiveSpaHeaders(`/estimate/${ESTIMATE_TOKEN}/assessment`, res);
    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    // Not estimate pages at all.
    expect(isEstimatePath(`/estimate/${ESTIMATE_TOKEN}/other`)).toBe(false);
    expect(isEstimatePath('/estimate')).toBe(false);
    expect(isEstimatePath('/api/estimates/0123456789abcdef0123456789abcdef/data')).toBe(false);
  });

  test('marks new-home postcard token pages noindex, no-referrer, and no-store; and every spelling the client route renders', () => {
    const HOME_TOKEN = '0123456789abcdef0123456789abcdef';
    const res = mockResponse();

    applySensitiveSpaHeaders(`/h/${HOME_TOKEN}`, res);

    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(isMailHomePath(`/h/${HOME_TOKEN}/`)).toBe(true);
    // Every spelling the client route renders gets the headers: any case, a percent-encoded letter, extra slashes, and
    // any token (a bad one only shows the not-available page under them).
    for (const alt of [`/H/${HOME_TOKEN}`, `/%68/${HOME_TOKEN}`, `/h/${HOME_TOKEN}//`, `/h/${HOME_TOKEN.toUpperCase()}`, '/h/not-a-token']) {
      expect(isMailHomePath(alt)).toBe(true);
    }
    expect(isMailHomePath('/h')).toBe(false);
    expect(isMailHomePath(`/h/${HOME_TOKEN}/extra`)).toBe(false);
    expect(isMailHomePath(`/api/public/home/${HOME_TOKEN}`)).toBe(false);
    expect(isMailHomePath(`/help/${HOME_TOKEN}`)).toBe(false);
  });

  test('marks secure-appointment card token pages noindex, no-referrer, and no-store', () => {
    const SECURE_TOKEN = 'a'.repeat(64);
    const res = mockResponse();

    applySensitiveSpaHeaders(`/secure/${SECURE_TOKEN}`, res);

    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  test('recognizes only full secure-card token document paths (both minted shapes)', () => {
    const SECURE_TOKEN = 'b'.repeat(64);
    expect(isSecureCardPath(`/secure/${SECURE_TOKEN}`)).toBe(true);
    expect(isSecureCardPath(`/secure/${SECURE_TOKEN}/`)).toBe(true);
    // Current mint: 22-char base64url (randomBytes(16) — the short-SMS-link
    // shape), same acceptance as secure-card-public's TOKEN_RE.
    const SHORT_TOKEN = 'Ab1-_c2Def3Ghi4Jkl5Mno'; // 22 base64url chars
    expect(SHORT_TOKEN).toHaveLength(22);
    expect(isSecureCardPath(`/secure/${SHORT_TOKEN}`)).toBe(true);
    expect(isSecureCardPath(`/secure/${SHORT_TOKEN}/`)).toBe(true);
    expect(isSecureCardPath('/secure/not-a-token')).toBe(false);
    expect(isSecureCardPath(`/secure/${'c'.repeat(32)}`)).toBe(false);
    expect(isSecureCardPath(`/secure/${'c'.repeat(21)}`)).toBe(false);
    expect(isSecureCardPath(`/secure/${'c'.repeat(23)}`)).toBe(false);
    expect(isSecureCardPath(`/api/public/secure-card/${SECURE_TOKEN}`)).toBe(false);
  });

  test('marks price-change notice token pages noindex, no-referrer, and no-store', () => {
    const res = mockResponse();

    applySensitiveSpaHeaders(`/price-change/${LAWN_TOKEN}`, res);

    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  test('recognizes only full price-change 32-hex token document paths', () => {
    expect(isPriceChangeNoticePath(`/price-change/${LAWN_TOKEN}`)).toBe(true);
    expect(isPriceChangeNoticePath(`/price-change/${LAWN_TOKEN}/`)).toBe(true);
    // The public API's TOKEN_RE accepts uppercased tokens — the shell matcher must too.
    expect(isPriceChangeNoticePath(`/price-change/${LAWN_TOKEN.toUpperCase()}`)).toBe(true);
    expect(isPriceChangeNoticePath('/price-change/not-a-real-token')).toBe(false);
    expect(isPriceChangeNoticePath('/api/public/price-change/0123456789abcdef0123456789abcdef')).toBe(false);
  });
});

describe('contract signing shell (/contract/<token>)', () => {
  const CONTRACT_TOKEN = 'c'.repeat(64);

  test('marks contract bearer pages noindex, no-referrer, and no-store', () => {
    const res = mockResponse();

    applySensitiveSpaHeaders(`/contract/${CONTRACT_TOKEN}`, res);

    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  test('recognizes only token-shaped contract paths (32–160 chars, matching contracts-public)', () => {
    expect(isContractPath(`/contract/${CONTRACT_TOKEN}`)).toBe(true);
    expect(isContractPath(`/contract/${CONTRACT_TOKEN}/`)).toBe(true);
    expect(isContractPath(`/contract/${'a'.repeat(32)}`)).toBe(true);
    expect(isContractPath(`/contract/${'a'.repeat(160)}`)).toBe(true);
    expect(isContractPath(`/contract/${'a'.repeat(31)}`)).toBe(false);
    expect(isContractPath(`/contract/${'a'.repeat(161)}`)).toBe(false);
    expect(isContractPath('/contract/')).toBe(false);
    expect(isContractPath(`/contracts/${CONTRACT_TOKEN}`)).toBe(false);
    expect(isContractPath(`/api/contracts/${CONTRACT_TOKEN}`)).toBe(false);
  });

  test('the appointment shell is noindex + no-referrer — its token can CONFIRM the visit', () => {
    const APPT_TOKEN = 'a'.repeat(64);
    expect(isAppointmentPath(`/appointment/${APPT_TOKEN}`)).toBe(true);
    expect(isAppointmentPath(`/appointment/${APPT_TOKEN}/`)).toBe(true);
    // Matches appointment-public.js TOKEN_RE exactly: 64 lowercase hex.
    expect(isAppointmentPath(`/appointment/${'a'.repeat(63)}`)).toBe(false);
    expect(isAppointmentPath(`/appointment/${'a'.repeat(65)}`)).toBe(false);
    expect(isAppointmentPath(`/appointment/${'A'.repeat(64)}`)).toBe(false);
    expect(isAppointmentPath(`/appointment/${'g'.repeat(64)}`)).toBe(false);
    expect(isAppointmentPath('/appointment/')).toBe(false);
    expect(isAppointmentPath(`/appointments/${APPT_TOKEN}`)).toBe(false);
    expect(isAppointmentPath(`/api/public/appointment/${APPT_TOKEN}`)).toBe(false);

    const res = mockResponse();
    applySensitiveSpaHeaders(`/appointment/${APPT_TOKEN}`, res);
    expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
    expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  test('protects /moving/:token across case, percent-encoding, and trailing slashes', () => {
    const MOVE_TOKEN = 'ab'.repeat(24);
    for (const path of [
      `/moving/${MOVE_TOKEN}`,
      `/Moving/${MOVE_TOKEN}/`,
      `/MOVING/${MOVE_TOKEN.toUpperCase()}//`,
      `/%6Doving/${MOVE_TOKEN}`,
      '/moving/not-a-token',
    ]) {
      expect(isMovingPath(path)).toBe(true);
      const res = mockResponse();
      applySensitiveSpaHeaders(path, res);
      expect(res.set).toHaveBeenCalledWith('X-Robots-Tag', 'noindex, nofollow, noarchive');
      expect(res.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
      expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    }
    expect(isMovingPath('/moving/')).toBe(false);
    expect(isMovingPath('/moving/a/b')).toBe(false);
    expect(isMovingPath(`/api/public/moving/${MOVE_TOKEN}`)).toBe(false);
  });
});
