import { Capacitor } from '@capacitor/core';
import { isNativeApp } from './platform';

// An older app build can lack the native side while the JS package still
// imports; the probe then never settles. Cap it so the lock cannot hang.
const PROBE_TIMEOUT_MS = 5000;
const PROBE_TIMEOUT = Symbol('probe-timeout');

function nativePluginPresent() {
  try { return Capacitor.isPluginAvailable('BiometricAuthNative'); } catch { return false; }
}

/**
 * Face ID / Touch ID app-lock helper (native only).
 *
 * Results: true = unlocked, false = still locked (cancel/fail), NEEDS_PHONE_CODE =
 * the Face ID plugin is missing from this build (the shell loads the LIVE portal,
 * so newer web code can run inside an older binary) or its probe threw. Owner
 * 11-26: the fallback there is the phone number code sign-in, never an open app.
 *
 * Fail-OPEN stays only on the web and when the device has no biometry / nothing
 * enrolled.
 *
 * CRUCIALLY, biometric LOCKOUT (too many failed attempts) is NOT fail-open — that
 * would reward failed attempts by opening the app. On lockout we still require an
 * explicit unlock via the device passcode (allowDeviceCredential). Only an
 * explicit cancelled/failed prompt keeps the app locked.
 */
export const NEEDS_PHONE_CODE = 'needs-phone-code';

let biometryUnavailable = false;
let pluginBroken = false;

function isBiometryLockout(info, BiometryErrorType) {
  const code = info?.code;
  return (BiometryErrorType && code === BiometryErrorType.biometryLockout)
    || /lockout/i.test(`${code ?? ''} ${info?.reason ?? ''}`);
}

async function probeBiometry(BiometricAuth) {
  let timer;
  try {
    const info = await Promise.race([
      BiometricAuth.checkBiometry(),
      new Promise((resolve) => { timer = setTimeout(() => resolve(PROBE_TIMEOUT), PROBE_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
    return info === PROBE_TIMEOUT ? { status: 'timeout' } : { status: 'ok', info };
  } catch {
    pluginBroken = true;
    return { status: 'broken' };
  }
}

export async function authenticateBiometric(reason = 'Unlock Waves') {
  if (!isNativeApp()) return true;
  if (pluginBroken) return NEEDS_PHONE_CODE;
  if (biometryUnavailable) return true;

  // Native side missing in this build (older binary, newer web code) →
  // phone code sign-in.
  if (!nativePluginPresent()) {
    pluginBroken = true;
    return NEEDS_PHONE_CODE;
  }

  // Load the plugin.
  let BiometricAuth;
  let BiometryErrorType;
  try {
    ({ BiometricAuth, BiometryErrorType } = await import('@aparajita/capacitor-biometric-auth'));
  } catch {
    pluginBroken = true;
    return NEEDS_PHONE_CODE;
  }

  // Probe availability. A throw means the plugin isn't implemented in this
  // build → phone code sign-in. A 5s timeout is transient bridge slowness:
  // stay locked (fail-closed) and let the customer tap Unlock to retry.
  const probe = await probeBiometry(BiometricAuth);
  if (probe.status !== 'ok') return probe.status === 'broken' ? NEEDS_PHONE_CODE : false;

  if (!probe.info?.isAvailable && !isBiometryLockout(probe.info, BiometryErrorType)) {
    // "Never had biometry" (unsupported / not enrolled) → fail open so a customer
    // without Face ID isn't trapped. LOCKOUT falls through to passcode prompt.
    biometryUnavailable = true;
    return true;
  }

  // Prompt: biometric when available, else (lockout) the OS falls back to the
  // device passcode via allowDeviceCredential. Only an explicit cancel/fail
  // keeps the app locked.
  try {
    await BiometricAuth.authenticate({
      reason,
      cancelTitle: 'Cancel',
      iosFallbackTitle: 'Use Passcode',
      allowDeviceCredential: true,
    });
    return true;
  } catch {
    return false;
  }
}
