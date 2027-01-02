/**
 * Service accents for active visits on the phone dispatch list.
 * Keep categories distinct and reserve red for visits that need attention.
 * Client-side category detection mirrors server/utils/service-normalizer.js.
 */

export const CATEGORY_COLORS = {
  pest:      { bg: '#065A8C', fg: '#FFFFFF' }, // ocean
  lawn:      { bg: '#065F46', fg: '#FFFFFF' }, // green
  mosquito:  { bg: '#7C3AED', fg: '#FFFFFF' }, // purple
  termite:   { bg: '#92400E', fg: '#FFFFFF' }, // amber/brown
  rodent:    { bg: '#334155', fg: '#FFFFFF' }, // slate
  tree:      { bg: '#0E7490', fg: '#FFFFFF' }, // teal
  inspection:{ bg: '#475569', fg: '#FFFFFF' }, // slate gray
  default:   { bg: '#1B2C5B', fg: '#FFFFFF' }, // navy
};

import { classifyTermiteScope } from '@estimate-termite-scope';

export function detectServiceCategory(serviceType) {
  const s = String(serviceType || '').toLowerCase();
  // Mirror server/utils/service-normalizer.js precedence (codex P2 #3038 r4):
  // tree & shrub names that also mention fertilization/weeds ("Tree & Shrub
  // Fertilization") are still tree & shrub — lawn wins only on an actual
  // lawn-surface token. Without this guard the /fertil|weed/ line below
  // classified those visits as lawn, diverging from the server.
  const treeToken = /tree|shrub|ornamental|palm|arborjet|bed weed/.test(s);
  const lawnSurfaceToken = /lawn|turf|sod|dethatch|top\s*dress|aerat/.test(s);
  if (treeToken && !lawnSurfaceToken && !/mosquito|termite|wdo/.test(s)) return 'tree';
  if (/lawn|turf|fertil|weed|dethatch|aerat|sod|top\s*dress/.test(s)) return 'lawn';
  if (/mosquito/.test(s)) return 'mosquito';
  // The same termite rule as the server normalizer (shared
  // estimate-termite-scope: termiticide, borate, the drill/recurring foam
  // forms; rodent foam sealing stays rodent), so the calendar color never
  // disagrees with server scheduling and report routing (Codex #5195 r1).
  if (classifyTermiteScope(s)) return 'termite';
  // bird box / roof-entry: rodent-exclusion hardware with no rodent token
  // in the catalog name (mirrors the server normalizer).
  if (/rodent|rat|mouse|mice|bird\s*box|roof-entry|trap[\s_-]*only/.test(s)) return 'rodent';
  if (/tree|shrub|palm|arborjet|ornamental/.test(s)) return 'tree';
  if (/inspect|assessment|consultation|estimat/.test(s)) return 'inspection';
  return 'pest';
}

export function serviceColor(serviceType) {
  return CATEGORY_COLORS[detectServiceCategory(serviceType)] || CATEGORY_COLORS.default;
}
