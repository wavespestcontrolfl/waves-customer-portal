// Cloudflare Turnstile loader for the portal's public lead forms (the /quote
// wizard). The PUBLIC site key is injected at build time; when it's absent
// (local dev / preview) callers no-op so forms keep working. The matching
// secret + server-side verification live in server/utils/turnstile.js
// (POST /api/leads), gated behind GATE_LEAD_TURNSTILE. Use the SAME Turnstile
// widget as the Astro fleet — just add the portal hostname to it.
export const TURNSTILE_SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY || '';

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loadPromise = null;

function attachScriptListeners(script, resolve) {
  const fail = () => {
    loadPromise = null;
    if (script.parentNode) script.parentNode.removeChild(script);
    resolve(null);
  };
  const finish = () => {
    if (window.turnstile) return resolve(window.turnstile);
    fail();
  };
  script.addEventListener('load', finish, { once: true });
  script.addEventListener('error', fail, { once: true });
}

// Inject the Turnstile API script once (explicit-render mode) and resolve with
// window.turnstile when ready. Clears the cached promise and failed script tag
// on load errors so a later retry can recover without a page reload.
export function loadTurnstile() {
  if (typeof window === 'undefined' || !TURNSTILE_SITE_KEY) return Promise.resolve(null);
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (loadPromise) return loadPromise;

  loadPromise = new Promise((resolve) => {
    const existing = document.querySelector('script[data-turnstile]');
    if (existing) {
      if (window.turnstile) return resolve(window.turnstile);
      attachScriptListeners(existing, resolve);
      return;
    }
    const script = document.createElement('script');
    script.src = SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.setAttribute('data-turnstile', '');
    attachScriptListeners(script, resolve);
    document.head.appendChild(script);
  });
  return loadPromise;
}
