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
  test('the service’s own lead an interesting tip for the whole line, which waits its turn (owner 2026-12-31)', () => {
    const groups = [{ id: 'for_service', tips: [tip('trench'), tip('myth', { hook: 'myth' })] }, { id: 'tree_shrub', tips: [tip('mulch'), tip('moss', { hook: 'myth' })] }];
    expect(suggestedTipId(library({ groups }))).toBe('myth');
    expect(suggestedTipId(library({ groups, lastSent: { myth: '2026-12-01' } }))).toBe('trench');
    expect(suggestedTipId(library({ groups, lastSent: { myth: '2026-12-01', trench: '2026-12-02' } }))).toBe('moss');
  });
  test('off a pest visit the post is one of the service’s own while it has any, even after all were sent', () => {
    const groups = [{ id: 'for_service', tips: [tip('females')] }, { id: 'lighting', tips: [tip('porch')] }];
    const blogPosts = { females: { url: '/mosquito' }, porch: { url: '/spiders' } };
    expect(suggestedPost(library({ line: 'mosquito', groups, blogPosts, lastSentPosts: { '/mosquito': '2026-12-01' } }))).toEqual({ url: '/mosquito' });
    expect(suggestedPost(library({ line: 'pest', groups, blogPosts, lastSentPosts: { '/mosquito': '2026-12-01' } }))).toEqual({ url: '/spiders' });
  });
  test('a lawn visit keeps the server’s order, which ranks by today’s findings', () => {
    const groups = [{ id: 'lawn', tips: [tip('webworm'), tip('cool', { hook: 'surprise' })] }];
    expect(suggestedTipId(library({ line: 'lawn', groups }))).toBe('webworm');
  });
  test('when every tip was sent, the one sent longest ago comes back first', () => {
    expect(suggestedTipId(library({ lastSent: { mulch: '2026-12-01', prune: '2025-03-01', roof: '2026-02-01' } }))).toBe('prune');
  });
  test('one this customer had waits its turn, and comes back when all were sent', () => {
    expect(suggestedTipId(library({ lastSent: { mulch: '2026-12-01' } }))).toBe('prune');
    expect(suggestedTipId(library({ lastSent: { mulch: '2026-12-01', prune: '2026-12-01', roof: '2026-12-01' } }))).toBe('mulch');
  });
  test('the post is the tip’s own, else one this service’s tips link to', () => {
    expect(suggestedPost(library({ lastSent: { mulch: '2026-12-01' } }))).toEqual({ id: 'post-prune' });
    expect(suggestedPost(library())).toEqual({ id: 'post-prune' });
    expect(suggestedPost(library({ blogPosts: {} }))).toBeNull();
  });
  test('a post this customer had waits until every other was sent, even when it is the tip’s own', () => {
    const blogPosts = { mulch: { url: '/a' }, prune: { url: '/b' }, roof: { url: '/a' } };
    const next = (lastSentPosts, extra) => suggestedPost(library({ blogPosts, lastSentPosts, ...extra })).url;
    expect(next({})).toBe('/a');
    expect(next({ '/a': '2026-11-01' })).toBe('/b');
    expect(next({ '/a': '2026-11-01', '/b': '2026-12-15' })).toBe('/a');
    expect(next({ '/a': '2026-12-15', '/b': '2026-11-01' })).toBe('/b');
  });
  test('a visit sold for one pest starts with its own tip and post, never another pest’s', () => {
    const groups = [{ id: 'for_service', tips: [tip('bait')] }, { id: 'lighting', tips: [tip('spider', { hook: 'myth' })] }];
    const general = library({ line: 'pest', groups, blogPosts: { spider: { id: 'post-spider' } } });
    expect([suggestedTipId(general), suggestedPost(general)]).toEqual(['spider', { id: 'post-spider' }]);
    const roach = { ...general, ownTipsOnly: true };
    expect([suggestedTipId(roach), suggestedPost(roach)]).toEqual(['bait', null]);
    expect(suggestedPost({ ...roach, blogPosts: { bait: { id: 'post-roach' }, spider: { id: 'post-spider' } } })).toEqual({ id: 'post-roach' });
  });
  test('a tip that speaks of the roach bait waits until gel bait is on the visit', () => {
    const roach = library({ line: 'pest', ownTipsOnly: true, blogPosts: {}, groups: [{ id: 'for_service', tips: [tip('bait', { needsBait: true }), tip('boxes')] }] });
    expect(suggestedTipId(roach)).toBe('boxes');
    expect(suggestedTipId(roach, { gelBait: true })).toBe('bait');
  });
  test('no library, nothing', () => {
    expect([suggestedTipId(null), suggestedPost(null)]).toEqual(['', null]);
  });
});
