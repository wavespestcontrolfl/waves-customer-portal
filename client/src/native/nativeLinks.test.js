// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  customerAppUrl,
  initNativeLinks,
  NATIVE_LINK_REFRESH_EVENT,
  navigateToCustomerUrl,
  openExternalUrl,
  registerNativeNavigator,
  safeExternalUrl,
  sameOriginUrl,
} from './nativeLinks';
import { handleVitePreloadError, resetStaleChunkReloadForTests } from '../lib/staleChunkReload';

const loc = { origin: 'https://portal.wavespestcontrol.com' };

describe('nativeLinks', () => {
  it('initNativeLinks is an inert no-op on web — must never touch location', async () => {
    const before = window.location.href;
    await expect(initNativeLinks()).resolves.toBeUndefined();
    expect(window.location.href).toBe(before);
  });

  it('sameOriginUrl accepts portal universal links and preserves path/query/hash', () => {
    expect(sameOriginUrl('https://portal.wavespestcontrol.com/l/abc123', loc).pathname).toBe('/l/abc123');
    const url = sameOriginUrl('https://portal.wavespestcontrol.com/pay/tok?src=sms#top', loc);
    expect(`${url.pathname}${url.search}${url.hash}`).toBe('/pay/tok?src=sms#top');
  });

  it('refuses foreign hosts and garbage — webview must not be steerable', () => {
    expect(sameOriginUrl('https://evil.example.com/pay/tok', loc)).toBeNull();
    // Same registrable domain but different host is still a different origin.
    expect(sameOriginUrl('https://www.wavespestcontrol.com/app', loc)).toBeNull();
    expect(sameOriginUrl('not a url', loc)).toBeNull();
    expect(sameOriginUrl('', loc)).toBeNull();
    expect(sameOriginUrl(null, loc)).toBeNull();
  });

  it('upgrades plain http on our own host to https and still refuses every other http form', () => {
    // Texted links carry no scheme (sms-link-policy strips https://); iOS opens
    // them as http://portal... and routes that into the app as a universal link.
    expect(sameOriginUrl('http://portal.wavespestcontrol.com/pay', loc).href)
      .toBe('https://portal.wavespestcontrol.com/pay');
    expect(customerAppUrl('http://portal.wavespestcontrol.com/l/abc123?src=sms#top', loc).href)
      .toBe('https://portal.wavespestcontrol.com/l/abc123?src=sms#top');
    expect(customerAppUrl('HTTP://PORTAL.wavespestcontrol.com/estimate/tok', loc).href)
      .toBe('https://portal.wavespestcontrol.com/estimate/tok');

    expect(sameOriginUrl('http://portal.wavespestcontrol.com:8080/pay', loc)).toBeNull();
    expect(sameOriginUrl('http://www.wavespestcontrol.com/pay', loc)).toBeNull();
    expect(sameOriginUrl('http://portal.wavespestcontrol.com.evil.example/pay', loc)).toBeNull();
    expect(customerAppUrl('http://evil.example/pay/token', loc)).toBeNull();
    expect(customerAppUrl('http://portal.wavespestcontrol.com//evil.example/login', loc)).toBeNull();
    expect(customerAppUrl('http://portal.wavespestcontrol.com/admin/customers', loc)).toBeNull();
    expect(customerAppUrl('ftp://portal.wavespestcontrol.com/pay', loc)).toBeNull();
    // A plain-http portal origin never upgrades anything.
    expect(sameOriginUrl('http://portal.wavespestcontrol.com/pay', { origin: 'http://portal.wavespestcontrol.com' }).href)
      .toBe('http://portal.wavespestcontrol.com/pay');
  });

  it('navigates a plain-http own-host link to its https form', () => {
    const assign = vi.fn();
    const navigationLocation = { ...loc, pathname: '/', search: '', hash: '', assign };
    expect(navigateToCustomerUrl('http://portal.wavespestcontrol.com/l/abc123', navigationLocation)).toBe(true);
    expect(assign).toHaveBeenCalledWith('https://portal.wavespestcontrol.com/l/abc123');
  });

  it('refuses protocol-relative smuggling via a same-origin double-slash path', () => {
    // pathname is //evil.example/login — location.assign(path) would treat it
    // as scheme-relative and leave the origin (codex P1 on #2496).
    expect(sameOriginUrl('https://portal.wavespestcontrol.com//evil.example/login', loc)).toBeNull();
    expect(sameOriginUrl('https://portal.wavespestcontrol.com//evil.example', loc)).toBeNull();
  });

  it('accepts customer push paths but rejects foreign, privileged, and ambiguous destinations', () => {
    expect(customerAppUrl('/?tab=documents', loc).href)
      .toBe('https://portal.wavespestcontrol.com/?tab=documents');
    expect(customerAppUrl('https://portal.wavespestcontrol.com/pay/token', loc).pathname).toBe('/pay/token');

    expect(customerAppUrl('https://evil.example/pay/token', loc)).toBeNull();
    expect(customerAppUrl('//evil.example/pay/token', loc)).toBeNull();
    expect(customerAppUrl('/admin/customers', loc)).toBeNull();
    expect(customerAppUrl('/tech', loc)).toBeNull();
    expect(customerAppUrl('/api/billing', loc)).toBeNull();
    expect(customerAppUrl('evil.example/login', loc)).toBeNull();
  });

  it.each(['/report/token?from=push#photos', '/?tab=billing&focus=payment-methods', '/?tab=dashboard&requestId=11111111-1111-4111-8111-111111111111'])('validates and preserves notification destination %s', (destination) => {
    const assign = vi.fn();
    const navigationLocation = {
      ...loc,
      pathname: '/',
      search: '',
      hash: '',
      assign,
    };

    expect(navigateToCustomerUrl(destination, navigationLocation)).toBe(true);
    expect(assign).toHaveBeenCalledWith(`https://portal.wavespestcontrol.com${destination}`);

    expect(navigateToCustomerUrl('https://evil.example/phish', navigationLocation)).toBe(false);
    expect(navigateToCustomerUrl('/admin', navigationLocation)).toBe(false);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('navigates again when a later notice opens the same request', () => {
    const assign = vi.fn();
    const navigationLocation = { ...loc, pathname: '/',
      search: '?tab=dashboard&requestId=request-1&requestEvent=status-1', hash: '', assign };
    expect(navigateToCustomerUrl('/?tab=dashboard&requestId=request-1&requestEvent=status-2', navigationLocation)).toBe(true);
    expect(assign).toHaveBeenCalledWith('https://portal.wavespestcontrol.com/?tab=dashboard&requestId=request-1&requestEvent=status-2');
  });

  it('stops a cancelled chunk load from reloading over its navigation, unless the navigation did not start', () => {
    // Device test 2026-10-31: WebKit cancels the page's in-flight chunk loads
    // as the link navigation starts, and the stale-chunk reload that followed
    // put every app link back on Home.
    resetStaleChunkReloadForTests();
    sessionStorage.clear();
    const reload = vi.fn();
    const preloadError = () => new Event('vite:preloadError', { cancelable: true });
    const started = { ...loc, pathname: '/', search: '', hash: '',
      assign: () => handleVitePreloadError(preloadError(), reload) };
    expect(navigateToCustomerUrl('/book', started)).toBe(true);
    handleVitePreloadError(preloadError(), reload);
    expect(reload).not.toHaveBeenCalled();

    resetStaleChunkReloadForTests();
    const refused = { ...started, assign: () => { throw new Error('navigation denied'); } };
    expect(navigateToCustomerUrl('/book', refused)).toBe(false);
    handleVitePreloadError(preloadError(), reload);
    expect(reload).toHaveBeenCalledTimes(1);
    resetStaleChunkReloadForTests();
    sessionStorage.clear();
  });

  it('uses the registered SPA navigator for customer app routes, keeps location.assign for /l/ and /r/ redirects, and dispatches refresh on current URL', () => {
    const spaNav = vi.fn();
    const unregister = registerNativeNavigator(spaNav);
    const assign = vi.fn();
    const originalLocation = window.location;
    const onRefresh = vi.fn();
    window.addEventListener(NATIVE_LINK_REFRESH_EVENT, onRefresh);
    try {
      vi.stubGlobal('location', { origin: originalLocation.origin, pathname: '/', search: '?tab=billing', hash: '', assign });
      expect(navigateToCustomerUrl('/pay/tok123?from=push#top')).toBe(true);
      expect(spaNav).toHaveBeenCalledWith('/pay/tok123?from=push#top');
      expect(assign).not.toHaveBeenCalled();

      // Server-redirect routes still use document navigation.
      expect(navigateToCustomerUrl('/l/short-code')).toBe(true);
      expect(assign).toHaveBeenCalledWith(`${originalLocation.origin}/l/short-code`);
      expect(navigateToCustomerUrl('/r/review-code')).toBe(true);
      expect(assign).toHaveBeenCalledWith(`${originalLocation.origin}/r/review-code`);

      // Tapping a notification for the already-displayed URL dispatches a refresh event.
      expect(navigateToCustomerUrl('/?tab=billing')).toBe(false);
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(onRefresh.mock.calls[0][0].detail).toEqual({ path: '/?tab=billing' });
    } finally {
      unregister();
      window.removeEventListener(NATIVE_LINK_REFRESH_EVENT, onRefresh);
      vi.unstubAllGlobals();
    }
  });

  it('safeExternalUrl and openExternalUrl validate allowed protocols and click a real anchor', () => {
    expect(safeExternalUrl('https://www.wavespestcontrol.com/quote/')).toBe('https://www.wavespestcontrol.com/quote/');
    expect(safeExternalUrl('http://example.com/a')).toBe('http://example.com/a');
    expect(safeExternalUrl('mailto:contact@wavespestcontrol.com')).toBe('mailto:contact@wavespestcontrol.com');
    expect(safeExternalUrl('tel:+19412975749')).toBe('tel:+19412975749');
    expect(safeExternalUrl('sms:+19412975749')).toBe('sms:+19412975749');
    expect(safeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalUrl('data:text/html,hi')).toBeNull();
    expect(safeExternalUrl('/relative')).toBeNull();

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      expect(openExternalUrl('https://www.wavespestcontrol.com/quote/')).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(openExternalUrl('javascript:alert(1)')).toBe(false);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
    }
  });

  it('keeps document navigation for /go/*, /?tab=request, and Stripe return URLs even when SPA navigator is registered', () => {
    const spa = vi.fn();
    const unregister = registerNativeNavigator(spa);
    const assign = vi.fn();
    const origLoc = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...origLoc, origin: 'https://portal.wavespestcontrol.com', pathname: '/', search: '', hash: '', assign },
    });
    try {
      expect(navigateToCustomerUrl('https://portal.wavespestcontrol.com/go/review')).toBe(true);
      expect(navigateToCustomerUrl('https://portal.wavespestcontrol.com/estimate/tok-1')).toBe(true);
      expect(navigateToCustomerUrl('https://portal.wavespestcontrol.com/report/tok-1#visit-recap')).toBe(true);
      expect(navigateToCustomerUrl('https://portal.wavespestcontrol.com/?tab=request')).toBe(true);
      expect(navigateToCustomerUrl('https://portal.wavespestcontrol.com/?tab=billing&invoice=inv-1')).toBe(true);
      expect(navigateToCustomerUrl('https://portal.wavespestcontrol.com/?tab=billing&stripe_setup_flow=portal_add_card&setup_intent=seti_1')).toBe(true);
      expect(navigateToCustomerUrl('https://portal.wavespestcontrol.com/?request=req-1&requestEvent=evt-2')).toBe(true);
      expect(spa).not.toHaveBeenCalled();
      expect(assign).toHaveBeenCalledTimes(7);
    } finally {
      unregister();
      Object.defineProperty(window, 'location', { configurable: true, value: origLoc });
    }
  });
});
