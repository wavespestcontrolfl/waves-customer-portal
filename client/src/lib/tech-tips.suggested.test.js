// The tip and blog post a completion sheet starts with (owner 2026-12-24).
import { describe, expect, test } from 'vitest';
import { suggestedPost, suggestedTipId } from './tech-tips';

const tip = (id, extra = {}) => ({ id, label: id, ...extra });
const library = (extra = {}) => ({
  line: 'tree_shrub', lastSent: {}, blogPosts: { roof: { id: 'post-roof' }, prune: { id: 'post-prune' } },
  groups: [{ id: 'exterior', tips: [tip('roof')] }, { id: 'tree_shrub', tips: [tip('trimmed', { namesWork: true }), tip('timer', { condition: 'irrigation' }), tip('mulch'), tip('prune')] }],
  ...extra,
});

describe('what a sheet starts with', () => {
  test('the line’s own tip leads, never one that claims work or that a setting covers', () => {
    expect(suggestedTipId(library())).toBe('mulch');
  });
  test('the service’s own tips lead the line’s', () => {
    expect(suggestedTipId(library({ groups: [{ id: 'for_service', tips: [tip('trench')] }, ...library().groups] }))).toBe('trench');
  });
  test('among the service’s own, one with a blog post leads', () => {
    expect(suggestedTipId(library({ groups: [{ id: 'for_service', tips: [tip('trench'), tip('prune')] }] }))).toBe('prune');
  });
  test('one this customer had lately waits its turn, and comes back when all were sent', () => {
    expect(suggestedTipId(library({ lastSent: { mulch: '2026-12-01' } }))).toBe('prune');
    expect(suggestedTipId(library({ lastSent: { mulch: '2026-12-01', prune: '2026-12-01', roof: '2026-12-01' } }))).toBe('mulch');
  });
  test('the post is the tip’s own, else one this service’s tips link to', () => {
    expect(suggestedPost(library({ lastSent: { mulch: '2026-12-01' } }))).toEqual({ id: 'post-prune' });
    expect(suggestedPost(library())).toEqual({ id: 'post-prune' });
    expect(suggestedPost(library({ blogPosts: {} }))).toBeNull();
  });
  test('no library, nothing', () => {
    expect([suggestedTipId(null), suggestedPost(null)]).toEqual(['', null]);
  });
});
