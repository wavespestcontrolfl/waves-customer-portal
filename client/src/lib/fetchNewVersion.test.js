// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNewVersionFetch } from './fetchNewVersion';
import { noteServerAnswer, resetPortalVersionForTests } from './portalVersion';

const answerFrom = (build, boot) => noteServerAnswer(new Headers({ 'x-portal-build': build, 'x-portal-boot': String(boot) }));

describe('fetching a new version in the background', () => {
  let stop;
  let posted;
  let later;
  const install = (nav = {}) => {
    posted = vi.fn();
    later = [];
    stop = installNewVersionFetch({
      nav: { onLine: true, serviceWorker: { controller: { postMessage: posted } }, ...nav }, wait: (run) => later.push(run),
    });
  };
  const runLater = () => later.splice(0).forEach((run) => run());
  beforeEach(() => {
    resetPortalVersionForTests();
    document.head.innerHTML = '<meta name="portal-build" content="build-a">';
  });
  afterEach(() => { stop(); document.head.innerHTML = ''; });

  it('asks the service worker once, a moment after a staff answer names a newer build, and never for a second one', () => {
    install();
    answerFrom('build-a', 1);
    expect(later).toHaveLength(0);
    answerFrom('build-b', 2);
    expect(posted).not.toHaveBeenCalled();
    runLater();
    expect(posted).toHaveBeenCalledExactlyOnceWith({ type: 'waves-save-new-version' });
    answerFrom('build-c', 3);
    runLater();
    expect(posted).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['offline', { onLine: false }], ['saving data', { connection: { saveData: true } }],
    ['on a slow link', { connection: { effectiveType: '3g' } }], ['without a service worker', { serviceWorker: undefined }],
  ])('asks nothing while the device is %s', (_why, nav) => {
    install(nav);
    answerFrom('build-b', 2);
    runLater();
    expect(posted).not.toHaveBeenCalled();
  });

  it('asks nothing when the server went back to the build this tab runs', () => {
    install();
    answerFrom('build-b', 2);
    answerFrom('build-a', 3);
    runLater();
    expect(posted).not.toHaveBeenCalled();
  });
});
