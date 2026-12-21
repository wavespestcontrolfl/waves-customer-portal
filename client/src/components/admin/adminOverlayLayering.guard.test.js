// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const ADMIN_SCAN_DIRS = [
  'components/admin',
  'components/dispatch',
  'components/payroll',
  'components/schedule',
  'components/tech',
  'pages/admin',
  'pages/tech',
];

// Frozen legacy allowlist: do not add new entries. Use ui/Dialog or ui/Sheet
// (default layer 120) so overlays always paint above AdminLayoutV2 chrome
// (mobile top bar z:90, mobile tab bar z:95, desktop sidebar z:100).
const LOW_Z_INSET0_ALLOWLIST = new Set([
  // Scoped inside CompletionPanel's zIndex: 1000 stacking context.
  'pages/admin/SchedulePage.jsx',
  // Schedule sheet ladder base (portaled after #root at z-[100]); keep frozen.
  'components/schedule/MobileAppointmentDetailSheet.jsx',
  'pages/admin/DispatchPageV2.jsx',
  // Legacy /tech ternary branch (dead under /admin/today -> zIndex: 105).
  'pages/tech/TechHomePage.jsx',
]);

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(jsx?|css)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function extractOpeningTag(lines, lineIdx) {
  let start = lineIdx;
  for (let j = lineIdx; j >= Math.max(0, lineIdx - 12); j -= 1) {
    if (lines[j].includes('<') && !lines[j].trim().startsWith('</')) { start = j; break; }
    if (lines[j].trim().endsWith('{') && !lines[j].trim().startsWith('//')) { start = j; break; }
  }
  const isJsx = lines[start].includes('<');
  let depth = 0;
  let end = Math.min(lines.length, lineIdx + 8);
  for (let j = start; j < Math.min(lines.length, start + 25); j += 1) {
    const s = lines[j];
    if (isJsx) {
      for (const ch of s) {
        if (ch === '{') depth += 1;
        else if (ch === '}') depth = Math.max(0, depth - 1);
      }
      if (depth === 0 && s.replace(/=>/g, '').includes('>') && j >= lineIdx) { end = j + 1; break; }
    } else if (s.includes('}') && j >= lineIdx) {
      end = j + 1;
      break;
    }
  }
  return lines.slice(start, end).join(' ');
}

function findLowZFullScreenOverlays(relPath, content) {
  const lines = content.split('\n');
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    const isFixedInset =
      /\bfixed\b[^"'`\n]*\binset-0\b/.test(line) ||
      /\binset-0\b[^"'`\n]*\bfixed\b/.test(line) ||
      (/position\s*:\s*['"]fixed['"]/.test(line) && /\binset\s*:\s*0\b/.test(lines.slice(i, i + 4).join(' ')));
    if (!isFixedInset) continue;
    const block = extractOpeningTag(lines, i);
    const zMatches = [
      ...[...block.matchAll(/(?<![\w-])z-(?:\[(\d+)\]|(\d+))(?![\w-])/g)].map((m) => Number(m[1] ?? m[2])),
      ...[...block.matchAll(/zIndex\s*:\s*(\d+)\b/g)].map((m) => Number(m[1])),
      ...[...block.matchAll(/z-index\s*:\s*(\d+)\b/gi)].map((m) => Number(m[1])),
    ];
    if (zMatches.length > 0 && Math.min(...zMatches) <= 100) {
      hits.push({ file: relPath, line: i + 1, z: Math.min(...zMatches) });
    }
  }
  return hits;
}

describe('Admin overlay layering and safe-area guard', () => {
  it('blocks any new full-screen admin overlay at z <= 100 (behind mobile bars or desktop sidebar)', () => {
    const violations = [];
    for (const relDir of ADMIN_SCAN_DIRS) {
      for (const full of walkFiles(path.join(SRC_ROOT, relDir))) {
        const rel = path.relative(SRC_ROOT, full).replace(/\\/g, '/');
        if (LOW_Z_INSET0_ALLOWLIST.has(rel)) continue;
        const content = fs.readFileSync(full, 'utf8');
        violations.push(...findLowZFullScreenOverlays(rel, content));
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps dead z-40 MobileScheduleSheet removed from DispatchPageV2', () => {
    const dispatch = fs.readFileSync(path.join(SRC_ROOT, 'pages/admin/DispatchPageV2.jsx'), 'utf8');
    expect(dispatch).not.toContain('function MobileScheduleSheet');
  });

  it('enforces safe-area insets on the fixed admin/field standalone overlays', () => {
    const mustCarrySafeTop = [
      // The Staff Entries dialogs moved to the shared Dialog, which pads the insets for every dialog built on it.
      'components/ui/Dialog.jsx',
      'components/ConsultationOutcomeSheet.jsx',
      'components/schedule/InPersonCardSheet.jsx',
      'components/tech/TechTreatmentZoneModal.jsx',
      'components/tech/tech-field.css',
      'pages/tech/TechHomePage.jsx',
    ];
    for (const rel of mustCarrySafeTop) {
      const content = fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');
      expect(content, `${rel} must pad env(safe-area-inset-top)`).toContain('safe-area-inset-top');
    }
    const techHome = fs.readFileSync(path.join(SRC_ROOT, 'pages/tech/TechHomePage.jsx'), 'utf8');
    const fieldCss = fs.readFileSync(path.join(SRC_ROOT, 'components/tech/tech-field.css'), 'utf8');
    // Check the report overlay and both field sheets separately. A repeated
    // inset on one must not cover a missing inset on another.
    expect(techHome).toMatch(/padding:\s*'env\(safe-area-inset-top[^}]*\}\}\s*onClick=\{closeProjectEditor\}/);
    expect(techHome).toContain('tf-picker-backdrop');
    expect(fieldCss).toMatch(/\.tf-picker-backdrop\s*\{[^}]*padding:\s*[^;]*env\(safe-area-inset-top/);
    expect(techHome).toContain('tf-qm-backdrop');
    expect(fieldCss).toMatch(/\.tf-qm-backdrop\s*\{[^}]*padding:\s*[^;]*env\(safe-area-inset-top/);
  });
});
