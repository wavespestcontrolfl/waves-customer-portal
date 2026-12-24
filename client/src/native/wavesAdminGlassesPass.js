// Commands from the glasses with the iPhone locked (server services/glasses-pass.js, app 1.15). The locked app has no
// staff sign-in, so the open page fetches a pass for this iPhone and hands it to the app, which keeps it in its Keychain.
// The page renews it each time it opens. Off, signed out or refused = the app is told to forget it. No answer from the
// server changes nothing: the pass ends by itself after a week.
import { adminFetch } from '../lib/adminFetch';
import { handGlassesPass, takesGlassesCommands } from './wavesAdminGlasses';

const RENEW_EVERY_MS = 60 * 60 * 1000;
const signIn = () => localStorage.getItem('waves_admin_token');

async function send(method, body) {
  const response = await adminFetch('/admin/glasses/pass', { method, ...(body ? { body } : {}) });
  if (response.status >= 500 || response.status === 429) throw new Error(`HTTP ${response.status}`);
  return response.ok ? response.json() : null; // null = not for this login, or switched off in Waves
}

/** Is this iPhone on? True, false, or null when this login cannot have it. The app gets what the server said. */
export async function renewGlassesPass({ on = false } = {}) {
  const auth = signIn();
  const answer = await send('POST', { on });
  if (auth !== signIn()) throw new Error('another sign-in meanwhile'); // this answer is not for it
  await handGlassesPass(answer?.pass || null);
  return answer && answer.on;
}

export async function endGlassesPass() {
  if (!await send('DELETE')) throw new Error('not ended');
  await handGlassesPass(null);
}

/** While the signed-in page is open: now, and when he comes back to it, at most once an hour. Returns a cleanup. */
export function keepGlassesPass() {
  let renewedAt = 0;
  const renew = async () => {
    if (document.visibilityState !== 'visible' || Date.now() - renewedAt < RENEW_EVERY_MS || !await takesGlassesCommands()) return;
    renewedAt = Date.now();
    await renewGlassesPass().catch(() => { renewedAt = 0; });
  };
  void renew();
  document.addEventListener('visibilitychange', renew);
  return () => document.removeEventListener('visibilitychange', renew);
}
