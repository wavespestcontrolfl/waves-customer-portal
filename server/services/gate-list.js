// Admin Settings → Advanced → Features: what each GATE_ variable is set to.
//
// The page used to read the gate map from the public /api/health reply. That
// reply stopped carrying gates on 2026-07-18 (#2853, the map told anyone which
// dark lanes exist), so the page showed an empty list and every cron badge read
// "Off". This builds the list for an authenticated, admin-only route.
//
// It reports the SETTING, not whether a feature runs. Whether a feature runs
// depends on its reader, and readers combine gates in many ways, some in other
// files (Codex rounds 1-7 on #6402 each found a new one). The setting is what
// the owner changes in Railway → Variables and can be shown exactly.
//
// The variables are every GATE_ name the code reads, from the generated
// docs/gate-index.md (`npm run gates:index`; check:domain-rules fails a PR
// that leaves it stale), plus any GATE_ variable set in the environment that
// the code no longer reads (shown as such, so stale settings can be found).
// Retired gates stay out. If the index cannot be read, the gate catalogue
// (knownGateCatalog(), feature-gates.js only) is the fallback.
//
// The value is the raw string, never trimmed: " true " is not "true" to a
// strict reader (some readers trim, some do not), so the page shows it as set. It is shown
// only when its trimmed form is a plain switch word, a timestamp or a version
// number on a gate registered as taking one; anything
// else (an allowlist of ids, say) shows as set, with the value withheld.

const fs = require('fs');
const path = require('path');
const featureGates = require('../config/feature-gates');
const { etParts } = require('../utils/datetime-et');
const { yieldToLoop } = require('../utils/yield-to-loop');
// Plain names for staff: { GATE_X: [name, one sentence] }. A gate not listed here
// shows a name made from its variable and the summary of its description.
const GATE_NAMES = require('../config/gate-names.json');

const GATE_INDEX = path.join(__dirname, '..', '..', 'docs', 'gate-index.md');

// Names the catalogue's token scan picks up that are not variables: the tail
// of the INVERTED_GATE_RE constant and the doc placeholder `GATE_X=value`.
// Built from parts so the gate-index scan does not list them as gates.
const NOT_GATES = new Set(['RE', 'X'].map((suffix) => `GATE_${suffix}`));

// Critical security and core-runtime gates that must never be turned off with
// one click from Settings → Features. Built from parts so scripts/lib/gate-scan
// does not register gate-list.js as a runtime reader of these variables.
const NON_FLIPPABLE_CORE_GATES = new Set([
  'ADMIN_MFA',
  'ADMIN_MFA_ENFORCE',
  'STAFF_DEFAULT_DENY',
  'STAFF_GOOGLE_SIGNIN',
  'TECH_LOGIN_PRIVACY',
  'TECH_STAFF_GUARDS',
  'CONTACT_LOGIN_HOLDER_ONLY',
  'CRON_JOBS',
].map((suffix) => `GATE_${suffix}`));
const CORE_GATE_REASON = 'Core security and runtime switches must be changed directly in Railway.';

// Production restart blackout windows (Eastern Time, owner 2026-10-26 / 11-02 / 11-03):
// flipping any Railway gate triggers a service restart, which would interrupt
// these scheduled jobs mid-run unless explicitly overridden with an audited reason.
const RESTART_BLACKOUT_WINDOWS = [
  {
    key: 'night_dispatch',
    label: '3:50–4:20 AM ET daily (nightly auto-dispatch)',
    startMinutes: 3 * 60 + 50,
    endMinutes: 4 * 60 + 20,
    daysOfWeek: null,
  },
  {
    key: 'monday_watering',
    label: '6:40–7:15 AM ET Mondays (weekly watering email)',
    startMinutes: 6 * 60 + 40,
    endMinutes: 7 * 60 + 15,
    daysOfWeek: [1],
  },
  {
    key: 'morning_content',
    label: '8:40–9:40 AM ET daily (9 AM content batch)',
    startMinutes: 8 * 60 + 40,
    endMinutes: 9 * 60 + 40,
    daysOfWeek: null,
  },
];

function activeRestartBlackoutWindow(now = new Date()) {
  const { hour, minute, dayOfWeek } = etParts(now);
  const mins = hour * 60 + minute;
  for (const w of RESTART_BLACKOUT_WINDOWS) {
    if (w.daysOfWeek && !w.daysOfWeek.includes(dayOfWeek)) continue;
    if (mins >= w.startMinutes && mins < w.endMinutes) {
      return { active: true, key: w.key, label: w.label };
    }
  }
  return null;
}

const SHOWN_WORD = /^(true|false|on|off|1|0|yes|no|shadow|auto|live|required|watch|pilot|plan|start|enforce|test|charge|restore|observe)$/i;
const SHOWN_TIMESTAMP = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/;

function gateSetting(name) {
  const raw = process.env[name];
  // Only an absent variable is "not set"; GATE_X= (empty) is a setting too.
  if (raw === undefined) return { set: false, value: null };
  const trimmed = raw.trim();
  const version = featureGates.NON_TRUE_MODE_GATES?.[name]?.integer && featureGates.isValidGateEnvValue(name, trimmed);
  if (version || trimmed === '' || SHOWN_WORD.test(trimmed) || SHOWN_TIMESTAMP.test(trimmed)) return { set: true, value: raw };
  return { set: true, value: null };
}

let indexCache = null;

// docs/gate-index.md lines: "- `GATE_X` — `file`, `file` — description".
function readGateIndex() {
  if (indexCache) return indexCache;
  const names = new Map();
  try {
    for (const line of fs.readFileSync(GATE_INDEX, 'utf8').split('\n')) {
      const m = line.match(/^- `(GATE_[A-Z0-9_]+)` — (?:`[^`]+`(?:, )?)+(?: — (.*))?$/);
      // The index leads each description with a [permanent] / [rollout]
      // lifecycle tag. It is a note for cleanup sweeps, not a description.
      if (m) names.set(m[1], (m[2] || '').replace(/^\[(?:permanent|rollout)\]\s*/, '') || null);
    }
  } catch {
    // unreadable index → catalogue fallback below
  }
  indexCache = names;
  return names;
}

// Whether Settings → Features may flip a gate, and if not, the one-line
// reason the row shows. The same check the Intelligence Bar's
// set_railway_gate applies (a plain on/off gate with a description line), plus
// the page's own exclusions: the flip switch itself stays Railway-only.
const FLIP_SWITCH = 'GATE_SETTINGS_GATE_FLIP';
const FLIP_SWITCH_REASON = 'This switch turns gate flipping on and off, so it is set in Railway only.';

// Shared core-gate exclusion used by both Settings → Features and the
// Intelligence Bar's set_railway_gate tool so both doors enforce the same lock.
function coreGateRefusal(name) {
  if (name === FLIP_SWITCH) {
    return { error: FLIP_SWITCH_REASON, code: 'by_owner_rule', rule: 'core_gate' };
  }
  if (NON_FLIPPABLE_CORE_GATES.has(name)) {
    return { error: CORE_GATE_REASON, code: 'by_owner_rule', rule: 'core_gate' };
  }
  return null;
}

function flipStatus(name, entry) {
  const core = coreGateRefusal(name);
  if (core) return { flippable: false, notFlippableReason: core.error };
  if (!entry) return { flippable: false, notFlippableReason: 'Not in the gate catalogue (no description line in feature-gates.js yet). Set it in Railway.' };
  if (entry.kind === 'mode') return { flippable: false, notFlippableReason: 'Takes a mode, timestamp or list, not just on/off. Set it in Railway.' };
  if (!entry.boolean) return { flippable: false, notFlippableReason: 'The code does not show it is a plain on/off switch. Set it in Railway.' };
  if (!entry.description) return { flippable: false, notFlippableReason: 'No description line in feature-gates.js yet, so it cannot be flipped here. Set it in Railway.' };
  return { flippable: true, notFlippableReason: null };
}

function kindOf(found) {
  if (found.has('strict') && found.has('loose')) return 'mixed';
  if (found.has('loose')) return 'loose';
  if (found.has('default_on') && !found.has('strict')) return 'default_on';
  return 'strict';
}

// How the code parses each gate, across EVERY file that reads it (the reader
// files docs/gate-index.md lists), not only feature-gates.js (codex #7732):
// 'strict' = every reader compares to exactly 'true'; 'loose' = every reader
// uses gateEnvValue (1 / true / on, any case); 'mixed' = both; 'default_on' =
// every reader compares to 'false' only (unset reads as on). Built once per
// process from the source files; a file that cannot be read adds nothing.
// Each file (30 MB in all) is read once, for all its gates together: searching
// it again for every gate held the whole server for over a second.
let readers = null;
function gateReaders() {
  if (readers) return readers;
  readers = { found: new Map(), unread: new Map() };
  try {
    const lines = fs.readFileSync(GATE_INDEX, 'utf8').matchAll(/^- `(GATE_[A-Z0-9_]+)` — ((?:`[^`\n]+`(?:, )?)+)/gm);
    for (const [, name, files] of lines) {
      readers.found.set(name, new Set());
      for (const [, file] of files.matchAll(/`([^`]+)`/g)) {
        readers.unread.set(file, (readers.unread.get(file) || new Set()).add(name));
      }
    }
  } catch {
    // unreadable index → every gate falls back to the catalogue's reader
  }
  return readers;
}

const GATE_READ = /process\.env\.(GATE_[A-Z0-9_]+) (?:(=== 'true')|[!=]== 'false')|gateEnvValue\('(GATE_[A-Z0-9_]+)'\)/g;
function readGateFile(file, names) {
  const { found, unread } = gateReaders();
  unread.delete(file);
  let src = '';
  // The names looked for are plain ASCII, and latin1 skips the slow decoding.
  try { src = fs.readFileSync(path.join(__dirname, '..', '..', file), 'latin1'); } catch { return; }
  for (const [, compared, strict, loose] of src.matchAll(GATE_READ)) {
    const name = compared || loose;
    if (names.has(name)) found.get(name).add(loose ? 'loose' : strict ? 'strict' : 'default_on');
  }
}

function readerKind(name) {
  const { found, unread } = gateReaders();
  for (const [file, names] of unread) readGateFile(file, names);
  return found.has(name) ? kindOf(found.get(name)) : null;
}

// Await this before listGates(): it does the once-per-process reading above a few files at a time, so the first look
// after a release does not hold up everyone else.
async function prepareGateList() {
  const steps = [() => featureGates.knownGateCatalog(), readGateIndex, gateReaders];
  for (const step of steps) {
    try { step(); } catch { /* listGates has its own fallback */ }
    await yieldToLoop();
  }
  let done = 0;
  for (const [file, names] of gateReaders().unread) {
    readGateFile(file, names);
    done += 1;
    if (done % 10 === 0) await yieldToLoop();
  }
}

// Mode values that do not turn the feature on: off words, the record-only and
// test-caller modes, and GATE_SCHEDULING_CAPACITY=plan, which the capacity
// check every dependent gate needs (scheduling/policy.js capacityEnabled())
// reads as off.
const MODES_READ_AS_OFF = new Set(['off', 'false', '0', 'shadow', 'observe', 'test', 'plan']);

// Whether the code reads the variable as on. A gate with registered modes is on
// for a valid mode other than those above. Default-ON (`!== 'false'`) gates
// read on unless explicitly set to 'false'. For opt-in gates, 'true' is on and
// an unset variable is off for every reader; any other value is on only when
// every reader takes it (a gateEnvValue-only gate: 1 / true / on, any case).
function readsOnFor(name, entry) {
  const raw = process.env[name];
  if (featureGates.NON_TRUE_MODE_GATES?.[name]) {
    return raw !== undefined && featureGates.isValidGateEnvValue(name, raw) && !MODES_READ_AS_OFF.has(raw.toLowerCase());
  }
  const kind = readerKind(name) || entry?.reader || 'strict';
  if (kind === 'default_on') return raw !== 'false';
  if (raw === undefined) return false;
  if (raw === 'true') return true;
  return kind === 'loose' && ['1', 'true', 'on'].includes(String(raw).toLowerCase());
}

// GATE_* names a gate's description says it depends on ("needs GATE_Y").
function mentionedGates(name, description) {
  return [...new Set(String(description || '').match(/GATE_[A-Z0-9_]*[A-Z0-9]/g) || [])].filter((n) => n !== name);
}

// The one or two plain sentences a row shows. The full description stays on
// the row's Details and on every confirmation card; nothing is flipped from
// this text. Drops who approved it and when, code references, and the notes on
// how the variable is read or rolled back.
const SUMMARY_MAX = 220;
const APPROVAL_LEAD = /^(?:owner\b|fable\b|audit\b|census\b|PR \d)/i;
const PLUMBING = /\b(?:read (?:live )?at call time|kill(?: switch)? ?[=:] ?(?:unset|delete|remove|set|turn|false)|rollback|strict(?:ly)? ={0,3} ?'true'|dark by default|ships dark|owner[ -]flips?|has a gate because|named risk|gates-and-env|byte-identical|byte for byte|approved spend)|^(?:off|unset) ?=|^owner \d{4}-|^est\. |^\$0/i;

// The approval note inside a sentence: "Lawn report, owner 2026-10-08, "ok go": ...".
const APPROVAL_ASIDE = /, owner\b(?:"[^"]*"|[^:;."])*\d{4}-\d\d-\d\d(?:"[^"]*"|[^:;."])*(?=[:;.]|$)/gi;

// Text after the "owner 2026-10-29, "ok go": " lead, if there is one.
function withoutApprovalLead(text) {
  if (!APPROVAL_LEAD.test(text)) return text;
  // Quoted words and bracketed notes are masked, so a colon inside one is not the end.
  const masked = text.slice(0, 320).replace(/"[^"]*"|\([^()]*\)|\[[^\]]*\]/g, (m) => '_'.repeat(m.length));
  const lead = masked.match(/^[^:]*:(?= )/);
  return lead ? withoutApprovalLead(text.slice(lead[0].length).trim()) : text;
}

function clipped(text) {
  if (text.length <= SUMMARY_MAX) return text;
  const head = text.slice(0, SUMMARY_MAX - 1);
  const breaks = [...head.matchAll(/[;:,] | [—-] /g)].map((m) => m.index).filter((i) => i > 80);
  return `${head.slice(0, breaks.length ? breaks[breaks.length - 1] : head.lastIndexOf(' '))}…`;
}

function summarizeGateDescription(description) {
  const full = String(description || '').trim();
  if (!full) return null;
  const plain = withoutApprovalLead(full.replace(/\*\*|`/g, '').replace(/\bmodes?: [\w |]*[;.] */gi, ''))
    .replace(APPROVAL_ASIDE, '')
    .replace(/\bread (?:live )?at call time via [\w.]+\(\): /gi, '')
    .replace(/ ?\((?=[^()]*(?:\.js|\/|_|GATE_))[^()]*(?:\([^()]*\)[^()]*)*\)/g, '')
    .replace(/ ?\[[^\]]*\]/g, '');
  const sentences = plain.split(/(?<=[.!?])\s+(?=[A-Z"'(])/)
    .map((sentence) => sentence.split(/;\s+/).filter((clause) => !PLUMBING.test(clause)).join('; ').trim())
    .filter(Boolean)
    .map((sentence) => (/[.!?…]$/.test(sentence) ? sentence : `${sentence}.`));
  if (!sentences.length) return clipped(full);
  const two = sentences.slice(0, 2).join(' ');
  // A first sentence that is only a label ("The job offer flow.") needs the next one.
  const text = two.length <= SUMMARY_MAX || sentences[0].length < 60 ? clipped(two) : clipped(sentences[0]);
  // A one-line description is already its own summary: same text, so no Details.
  if (text.toLowerCase().replace(/\.$/, '') === full.toLowerCase().replace(/\.$/, '')) return full;
  return text[0].toUpperCase() + text.slice(1);
}

function listGates() {
  let catalog = new Map();
  try {
    catalog = featureGates.knownGateCatalog();
  } catch {
    catalog = new Map();
  }
  const retired = featureGates.RETIRED_GATES || new Set();
  const index = readGateIndex();
  const read = index.size ? index : new Map([...catalog.keys()].map((name) => [name, null]));
  const names = new Set([...read.keys(), ...Object.keys(process.env).filter((n) => /^GATE_[A-Z0-9_]+$/.test(n))]);
  return [...names]
    .filter((name) => !NOT_GATES.has(name) && !retired.has(name))
    .map((name) => {
      const description = catalog.get(name)?.description || read.get(name) || null;
      return {
        name,
        label: GATE_NAMES[name]?.[0] || null,
        ...gateSetting(name),
        readByCode: read.has(name),
        description,
        summary: GATE_NAMES[name]?.[1] || summarizeGateDescription(description),
        inverted: catalog.get(name)?.inverted === true,
        readsOn: readsOnFor(name, catalog.get(name)),
        takesMode: catalog.get(name)?.kind === 'mode',
        ...flipStatus(name, catalog.get(name)),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = {
  listGates,
  prepareGateList,
  gateSetting,
  flipStatus,
  coreGateRefusal,
  mentionedGates,
  readsOnFor,
  summarizeGateDescription,
  activeRestartBlackoutWindow,
  FLIP_SWITCH,
  CORE_GATE_REASON,
  NON_FLIPPABLE_CORE_GATES,
  RESTART_BLACKOUT_WINDOWS,
};
