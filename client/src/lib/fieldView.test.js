// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIELD_VIEW_LANDING_STATE, fieldViewLanding, signInReturnLocation, todayLinkTarget } from './fieldView';
import { etDateString } from './timezone';
import { adminNavigationPreferenceKey, forgetFieldView, readFieldViewPreference } from './fieldViewRole';
import { saveStaffOfflinePass } from './adminAuth';
import { FIELD_VIEW_ASSETS_ID } from './fieldViewAssets';

const storageOf = (entries) => ({ getItem: (key) => (key in entries ? entries[key] : null) });
const on = JSON.stringify({ version: 2, fieldView: true });
const ADMIN = { id: 'acct-1', name: 'Fixture Admin', role: 'admin' };

function staffJwt(exp = Math.floor(Date.now() / 1000) + 3600, sig = 'fixture-signature') {
  const part = (value) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${part({ alg: 'HS256' })}.${part({ exp })}.${sig}`;
}
// A device a verified check left signed in: the token, its offline pass and
// the login's saved switch (null: none saved).
function signedIn({ token = staffJwt(), profile = ADMIN, passToken = token, fieldView = true } = {}) {
  localStorage.setItem('waves_admin_token', token);
  saveStaffOfflinePass(passToken, profile);
  if (fieldView !== null) localStorage.setItem(adminNavigationPreferenceKey(profile.id || 'none'), JSON.stringify({ version: 2, fieldView }));
}

const clearDevice = () => { localStorage.clear(); forgetFieldView(); };
afterEach(clearDevice);

describe('fieldViewLanding (an open of /admin, before the session check)', () => {
  it('sends /admin and /admin/ where a technician lands when this token\'s offline pass is an admin with Field view on', () => {
    signedIn();
    expect(fieldViewLanding('/admin')).toBe('/admin/dispatch?tab=schedule');
    expect(fieldViewLanding('/admin/')).toBe('/admin/dispatch?tab=schedule');
    expect(fieldViewLanding('/ADMIN')).toBe('/admin/dispatch?tab=schedule');
  });

  it('leaves every other path alone', () => {
    signedIn();
    for (const pathname of ['/admin/dashboard', '/admin/today', '/admin/customers', '/', '/administrator', '']) {
      expect(fieldViewLanding(pathname), pathname).toBeNull();
    }
  });

  it('does nothing with the switch off, missing, or saved for another login', () => {
    signedIn({ fieldView: false });
    expect(fieldViewLanding('/admin')).toBeNull();
    clearDevice();
    signedIn({ fieldView: null });
    expect(fieldViewLanding('/admin')).toBeNull();
    localStorage.setItem(adminNavigationPreferenceKey('acct-2'), on);
    expect(fieldViewLanding('/admin')).toBeNull();
  });

  // Pre-push P1: an expired session must not move on, or the sign-in
  // it ends in returns the next login there.
  it('does nothing when the token has expired, so the shell checks the login at /admin', () => {
    signedIn({ token: staffJwt(Math.floor(Date.now() / 1000) - 60) });
    expect(fieldViewLanding('/admin')).toBeNull();
  });

  it('does nothing with no token, no pass, or a pass left for another token', () => {
    signedIn();
    localStorage.removeItem('waves_admin_token');
    expect(fieldViewLanding('/admin')).toBeNull();
    clearDevice();
    localStorage.setItem('waves_admin_token', staffJwt());
    localStorage.setItem(adminNavigationPreferenceKey('acct-1'), on);
    expect(fieldViewLanding('/admin')).toBeNull();
    clearDevice();
    signedIn({ passToken: staffJwt(undefined, 'older-signature') });
    expect(fieldViewLanding('/admin')).toBeNull();
  });

  it('sends a technician to Schedule, with a connection or none, and ignores non-staff roles', () => {
    signedIn({ profile: { id: 'tech-1', name: 'Fixture Tech', role: 'technician' }, fieldView: null });
    expect(fieldViewLanding('/admin')).toBe('/admin/dispatch?tab=schedule');
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(fieldViewLanding('/admin/')).toBe('/admin/dispatch?tab=schedule');
    clearDevice();
    signedIn({ profile: { id: 'other-1', name: 'Fixture Guest', role: 'customer' }, fieldView: true });
    expect(fieldViewLanding('/admin')).toBeNull();
    onLine.mockRestore();
    expect(fieldViewLanding('/admin')).toBeNull();
  });

  // The dashboard cannot open with no connection, so an admin who drives a route gets Schedule too.
  it('sends an admin to Schedule while the phone has no connection, and leaves them to the shell with one', () => {
    signedIn({ fieldView: null });
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(fieldViewLanding('/admin')).toBe('/admin/dispatch?tab=schedule');
    expect(fieldViewLanding('/admin/customers')).toBeNull();
    localStorage.removeItem('waves_tech_offline_pass');
    expect(fieldViewLanding('/admin')).toBeNull();
    onLine.mockRestore();
    signedIn({ fieldView: null });
    expect(fieldViewLanding('/admin')).toBeNull();
  });

  it('does nothing for a bad saved value or storage that throws', () => {
    signedIn();
    localStorage.setItem(adminNavigationPreferenceKey('acct-1'), '{nope');
    expect(fieldViewLanding('/admin')).toBeNull();
    localStorage.setItem(adminNavigationPreferenceKey('acct-1'), JSON.stringify({ fieldView: 'true' }));
    forgetFieldView();
    expect(fieldViewLanding('/admin')).toBeNull();
    forgetFieldView();
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = () => { throw new Error('blocked'); };
    try { expect(fieldViewLanding('/admin')).toBeNull(); } finally { Storage.prototype.getItem = getItem; }
  });
});

describe('signInReturnLocation', () => {
  it('returns a Field view landing to /admin, and any other address to itself', () => {
    expect(signInReturnLocation({ pathname: '/admin/dispatch', search: '?tab=schedule', hash: '', state: FIELD_VIEW_LANDING_STATE }))
      .toEqual({ pathname: '/admin', search: '', hash: '' });
    const byHand = { pathname: '/admin/dispatch', search: '?tab=schedule', hash: '', state: null };
    expect(signInReturnLocation(byHand)).toBe(byHand);
    const other = { pathname: '/admin/customers', search: '', hash: '', state: { from: 'x' } };
    expect(signInReturnLocation(other)).toBe(other);
  });
});

// Pre-push P1 (rounds 5 to 7): Field view readies Schedule's code for an open
// with no signal, and says when it could not. A fresh module per test,
// because a session warms once per page.
describe('warmFieldViewLanding', () => {
  const PAGE_FILES = ['/assets/AdminDispatchPage-b2.js', '/assets/VisitMenu-c3.css', '/assets/DispatchPageV2-d4.js'];

  // The page's own build list, as the build writes it into index.html.
  function listPageFiles(files = PAGE_FILES) {
    const element = document.createElement('script');
    element.type = 'application/json';
    element.id = FIELD_VIEW_ASSETS_ID;
    element.textContent = JSON.stringify(files);
    document.head.appendChild(element);
  }

  // A shell page as the build writes it, listing `files`.
  const savedShell = (files) => `<!doctype html><html><head><script type="application/json" id="${FIELD_VIEW_ASSETS_ID}">${JSON.stringify(files)}</script></head><body></body></html>`;

  // A service worker in control of the page. It stores a file a moment after
  // it answered the request for it, unless `stores` says it cannot. `shell`
  // is the page it saved for an open with no signal ('/'): its HTML (by
  // default this page's own build), an Error its read throws, or null when
  // none is saved. `cache.saveShell(html)` replaces it, as a newer tab does.
  function controlledBy({ stored = [], stores = () => true, shell = savedShell(PAGE_FILES), adminShell = null } = {}) {
    const cache = new Set(stored);
    let shellPage = shell;
    let adminShellPage = adminShell;
    cache.saveShell = (html) => { shellPage = html; };
    cache.saveAdminShell = (html) => { adminShellPage = html; };
    const shellResponse = (page) => (page === null ? undefined : {
      text: async () => {
        if (page instanceof Error) throw page;
        return page;
      },
    });
    vi.stubGlobal('caches', {
      match: vi.fn(async (url) => {
        if (url === '/__waves/admin-shell') return shellResponse(adminShellPage);
        if (url === '/') return shellResponse(shellPage);
        return cache.has(url) ? {} : undefined;
      }),
    });
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (stores(url)) setTimeout(() => cache.add(url), 100);
      return { arrayBuffer: async () => new ArrayBuffer(0) };
    }));
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: {} } });
    return cache;
  }

  async function freshWarm() {
    vi.resetModules();
    return (await import('./fieldView')).warmFieldViewLanding;
  }

  afterEach(() => {
    document.getElementById(FIELD_VIEW_ASSETS_ID)?.remove();
    delete navigator.serviceWorker;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Pre-push P1 (round 8): the worker claims a stored file for this build only
  // when it answers a request for it, so the warm asks for every file.
  it('asks the worker for every file, stored or not, and reports true once it stored each', async () => {
    vi.useFakeTimers();
    listPageFiles();
    controlledBy({ stored: ['/assets/AdminDispatchPage-b2.js'] });
    const warm = await freshWarm();
    const ready = warm();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(ready).resolves.toBe(true);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(PAGE_FILES);
  });

  it('reports false when the worker could not store a file (full storage)', async () => {
    vi.useFakeTimers();
    listPageFiles();
    controlledBy({ stores: (url) => url !== '/assets/DispatchPageV2-d4.js' });
    const warm = await freshWarm();
    const ready = warm();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(ready).resolves.toBe(false);
  });

  it('reports true at once when the phone holds every file, after asking the worker for each', async () => {
    listPageFiles();
    controlledBy({ stored: PAGE_FILES });
    const warm = await freshWarm();
    await expect(warm()).resolves.toBe(true);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(PAGE_FILES);
  });

  // Pre-push P1 (round 11): an open with no signal gets the shell the worker
  // saved last, and a tab on a newer deploy can replace it. Its files count.
  const NEWER_FILES = ['/assets/AdminDispatchPage-e5.js', '/assets/VisitMenu-c3.css', '/assets/DispatchPageV2-f6.js'];
  it("asks for the saved shell's files too, and reports false while one is not stored", async () => {
    vi.useFakeTimers();
    listPageFiles();
    controlledBy({ shell: savedShell(NEWER_FILES), stores: (url) => url !== NEWER_FILES[2] });
    const warm = await freshWarm();
    const ready = warm();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(ready).resolves.toBe(false);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([...PAGE_FILES, NEWER_FILES[0], NEWER_FILES[2]]);
  });
  it("still needs this page's own files when the saved shell is another build", async () => {
    vi.useFakeTimers();
    listPageFiles();
    controlledBy({ shell: savedShell(NEWER_FILES), stored: NEWER_FILES, stores: (url) => url !== PAGE_FILES[0] });
    const warm = await freshWarm();
    const ready = warm();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(ready).resolves.toBe(false);
  });
  it("with no signal counts the saved shell's files too", async () => {
    listPageFiles();
    const cache = controlledBy({ shell: savedShell(NEWER_FILES), stored: PAGE_FILES });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const warm = await freshWarm();
    await expect(warm()).resolves.toBe(false);
    NEWER_FILES.forEach((file) => cache.add(file));
    await expect(warm()).resolves.toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
  // Pre-push P1 (follow-up round 1): with no saved shell to check, an open
  // with no signal cannot be shown to work, even when the phone holds this
  // page's files. The try still asks for them.
  it('reports false with no readable list in a saved shell, also with no signal, and still asks for the files', async () => {
    listPageFiles();
    for (const shell of ['<!doctype html><html><head></head><body></body></html>', new Error('read failed'), null]) {
      controlledBy({ shell, stored: PAGE_FILES });
      await expect((await freshWarm())()).resolves.toBe(false);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(PAGE_FILES);
      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      await expect((await freshWarm())()).resolves.toBe(false);
      onLine.mockRestore();
    }
  });
  // Pre-push P1 (follow-up round 1): another tab can save a newer deploy's
  // shell under the same worker, so a try that worked holds only while the
  // saved shell is the one it checked.
  it('reuses a try that worked while the saved shell stays the same, and tries anew once another tab replaced it', async () => {
    listPageFiles();
    const cache = controlledBy({ stored: [...PAGE_FILES, ...NEWER_FILES] });
    const warm = await freshWarm();
    await expect(warm()).resolves.toBe(true);
    await expect(warm()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(PAGE_FILES.length);
    cache.saveShell(savedShell(NEWER_FILES));
    await expect(warm()).resolves.toBe(true);
    expect(fetch.mock.calls.slice(PAGE_FILES.length).map(([url]) => url)).toEqual([...PAGE_FILES, NEWER_FILES[0], NEWER_FILES[2]]);
    await expect(warm()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(PAGE_FILES.length * 2 + 2);
  });

  // Pre-push P1 (rounds 8 and 9): a try before the worker took control must
  // not block the page for good, and the shell's mount on every page change
  // must not download the same files again and again.
  it('keeps a failed try for 5 minutes: a call reuses it, then runs again; a tap runs at once', async () => {
    vi.useFakeTimers();
    listPageFiles();
    controlledBy({ stored: PAGE_FILES });
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: null } });
    const warm = await freshWarm();
    await expect(warm()).resolves.toBe(false);
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: {} } });
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    await expect(warm()).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 1000);
    await expect(warm()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(PAGE_FILES.length);
    await expect(warm()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(PAGE_FILES.length);
    await expect(warm({ again: true })).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(PAGE_FILES.length * 2);
  });

  // Pre-push P1 (round 9): a download that stalls must not hold the try open.
  it('gives up on a stalled download after 60 s: cancels the rest and reports false', async () => {
    vi.useFakeTimers();
    listPageFiles();
    controlledBy({ stored: PAGE_FILES.slice(0, 2) });
    const signals = [];
    fetch.mockImplementation((url, options) => {
      signals.push(options?.signal);
      return url === PAGE_FILES[2] ? new Promise(() => {}) : Promise.resolve({ arrayBuffer: async () => new ArrayBuffer(0) });
    });
    const warm = await freshWarm();
    let settled = false;
    const ready = warm().then((value) => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(59 * 1000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 1000);
    await expect(ready).resolves.toBe(false);
    expect(signals).toHaveLength(PAGE_FILES.length);
    expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
  });

  // Pre-push P1 (round 9): the Settings row shows the newest try's answer.
  it("shares the newest try's answer: null while it runs, then its result", async () => {
    listPageFiles();
    controlledBy({ stored: PAGE_FILES });
    vi.resetModules();
    const fieldView = await import('./fieldView');
    const heard = vi.fn();
    const stop = fieldView.subscribeFieldViewReadiness(heard);
    expect(fieldView.fieldViewReadiness()).toBeNull();
    const ready = fieldView.warmFieldViewLanding();
    expect(fieldView.fieldViewReadiness()).toBeNull();
    await expect(ready).resolves.toBe(true);
    expect(fieldView.fieldViewReadiness()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(2);
    fieldView.warmFieldViewLanding();
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    await fieldView.warmFieldViewLanding({ again: true });
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("never lets an older try that ends late overwrite a newer try's answer", async () => {
    vi.useFakeTimers();
    listPageFiles();
    const cache = controlledBy({ stored: PAGE_FILES });
    let release;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ arrayBuffer: async () => new ArrayBuffer(0) }); }));
    vi.resetModules();
    const fieldView = await import('./fieldView');
    const older = fieldView.warmFieldViewLanding();
    const newer = fieldView.warmFieldViewLanding({ again: true });
    await vi.advanceTimersByTimeAsync(200);
    await expect(newer).resolves.toBe(true);
    cache.delete(PAGE_FILES[2]);
    release();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(older).resolves.toBe(false);
    expect(fieldView.fieldViewReadiness()).toBe(true);
  });

  // Pre-push P1 (round 9): with no signal the row's answer must still be
  // true when the phone already holds every file.
  it('with no signal asks for nothing, answers from storage alone, and keeps nothing', async () => {
    listPageFiles();
    const cache = controlledBy({ stored: PAGE_FILES.slice(0, 2) });
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const warm = await freshWarm();
    await expect(warm()).resolves.toBe(false);
    cache.add(PAGE_FILES[2]);
    await expect(warm()).resolves.toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    onLine.mockReturnValue(true);
    await expect(warm()).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(PAGE_FILES.length);
  });

  it('with no service worker in control reports false and asks for nothing', async () => {
    listPageFiles();
    controlledBy();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: null } });
    const warm = await freshWarm();
    await expect(warm()).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('with no list says nothing on the dev server, and false in a production build', async () => {
    controlledBy();
    await expect((await freshWarm())()).resolves.toBeNull();
    vi.stubEnv('DEV', '');
    await expect((await freshWarm())()).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("tries once per page; the switch's own tap tries again", async () => {
    listPageFiles();
    controlledBy({ stored: PAGE_FILES });
    const warm = await freshWarm();
    const first = warm();
    expect(warm()).toBe(first);
    await expect(first).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(PAGE_FILES.length);
    await expect(warm({ again: true })).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(PAGE_FILES.length * 2);
  });

  it('keeps waiting past 3 s while the worker steadily stores a large file list', async () => {
    vi.useFakeTimers();
    const manyFiles = Array.from({ length: 24 }, (_, idx) => `/assets/PageChunk-${idx}.js`);
    listPageFiles(manyFiles);
    const cache = controlledBy({ shell: savedShell(manyFiles), stores: () => false });
    let nextToStore = 0;
    fetch.mockImplementation(async (url) => {
      const delay = (nextToStore += 1) * 250; // 24 files x 250ms = 6.0s (> old 3s cutoff)
      setTimeout(() => cache.add(url), delay);
      return { arrayBuffer: async () => new ArrayBuffer(0) };
    });
    const warm = await freshWarm();
    const ready = warm();
    await vi.advanceTimersByTimeAsync(7000);
    await expect(ready).resolves.toBe(true);
  });

  it('checks the isolated admin shell (/__waves/admin-shell) before /', async () => {
    vi.useFakeTimers();
    listPageFiles();
    controlledBy({
      shell: savedShell(PAGE_FILES),
      adminShell: savedShell(NEWER_FILES),
      stored: PAGE_FILES,
      stores: (url) => url !== NEWER_FILES[2],
    });
    const warm = await freshWarm();
    const ready = warm();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(ready).resolves.toBe(false);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([...PAGE_FILES, NEWER_FILES[0], NEWER_FILES[2]]);
  });

  it('does not fall back to / when /__waves/admin-shell exists without a readable list', async () => {
    listPageFiles();
    controlledBy({
      shell: savedShell(PAGE_FILES),
      adminShell: '<!doctype html><html><head></head><body></body></html>',
      stored: PAGE_FILES,
    });
    await expect((await freshWarm())()).resolves.toBe(false);
  });

  it('recovers mid-warm when the worker commits a newer saved shell after a deploy, even if an old-deploy fetch rejected', async () => {
    vi.useFakeTimers();
    const OLD_FILES = ['/assets/AdminDispatchPage-old1.js', '/assets/DispatchPageV2-old2.js'];
    listPageFiles();
    const cache = controlledBy({
      shell: savedShell(OLD_FILES),
      stores: (url) => PAGE_FILES.includes(url),
    });
    const baseFetch = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (
      OLD_FILES.includes(url) ? Promise.reject(new Error('old deploy gone')) : baseFetch(url, options)
    ));
    setTimeout(() => cache.saveAdminShell(savedShell(PAGE_FILES)), 900);
    const warm = await freshWarm();
    const ready = warm();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(ready).resolves.toBe(true);
  });

  it('retries inside the 5-minute cooldown once the saved shell changes, without looping on full storage', async () => {
    vi.useFakeTimers();
    const OLD_FILES = ['/assets/AdminDispatchPage-old1.js', '/assets/DispatchPageV2-old2.js'];
    listPageFiles();
    const cache = controlledBy({
      shell: savedShell(OLD_FILES),
      stores: (url) => PAGE_FILES.includes(url),
    });
    const warm = await freshWarm();
    const first = warm();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(first).resolves.toBe(false);
    const fetchesAfterFail = fetch.mock.calls.length;

    // Same shell + missing files still unstored: stays cached with zero fetches.
    await expect(warm()).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(fetchesAfterFail);

    // Worker finishes committing the new deploy's admin shell: retries immediately.
    cache.saveAdminShell(savedShell(PAGE_FILES));
    const retry = warm();
    await vi.advanceTimersByTimeAsync(500);
    await expect(retry).resolves.toBe(true);
    expect(fetch.mock.calls.length).toBeGreaterThan(fetchesAfterFail);
  });

  it('promotes a timed-out warm to ready from local storage without refetching once all files finish saving', async () => {
    vi.useFakeTimers();
    listPageFiles();
    const cache = controlledBy({ stores: (url) => url !== PAGE_FILES[2] });
    vi.resetModules();
    const fieldView = await import('./fieldView');
    const first = fieldView.warmFieldViewLanding();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(first).resolves.toBe(false);
    expect(fieldView.fieldViewReadiness()).toBe(false);
    const fetchesAfterFail = fetch.mock.calls.length;

    // Background worker finishes writing the last file 10 s later (inside 5-min window).
    cache.add(PAGE_FILES[2]);
    await vi.advanceTimersByTimeAsync(10 * 1000);
    await expect(fieldView.warmFieldViewLanding()).resolves.toBe(true);
    expect(fieldView.fieldViewReadiness()).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(fetchesAfterFail);
  });
});

describe('readFieldViewPreference', () => {
  it('reads true only for a saved boolean true, per account', () => {
    const storage = storageOf({ [adminNavigationPreferenceKey('acct-1')]: on });
    expect(readFieldViewPreference('acct-1', storage)).toBe(true);
    expect(readFieldViewPreference('acct-2', storage)).toBe(false);
    expect(readFieldViewPreference('', storage)).toBe(false);
  });
});

describe('todayLinkTarget', () => {
  const day = `/admin/dispatch?tab=schedule&date=${etDateString()}&appointment=`;
  it.each([
    ['no visit', '', '/admin/dispatch?tab=schedule'],
    ['the visit that was open', '?visit=row%3Av1', `${day}v1`],
    ['an arrival alert, over the visit that was open', '?visit=row%3Av1&alertVisit=v2', `${day}v2&alert=arrival`],
    ['a stop with no visit of its own', '?visit=visit%3Ag1', '/admin/dispatch?tab=schedule'],
  ])('sends an old Today link to Schedule: %s', (_, search, target) => {
    expect(todayLinkTarget(search)).toBe(target);
  });
});
