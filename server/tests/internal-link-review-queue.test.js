jest.mock('../models/db', () => jest.fn());

const db = require('../models/db');
const reviewQueue = require('../services/content/internal-link-review-queue');

describe('internal-link review queue (retired robot — read + dismiss only)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('disables requeue and verify_now actions while keeping dismiss available for pre-PR rows', () => {
    const candidate = reviewQueue.buildTaskItem({
      id: 'task-1',
      status: 'patch_candidate',
      source_file: 'src/content/services/source.md',
      target_url: '/target/',
      anchor_text: 'target anchor',
      topical_relevance_score: '0.8750',
      target_indexable: true,
      target_canonical_matches: true,
      updated_at: '2026-05-28T07:00:00Z',
    });

    expect(candidate.topical_relevance_score).toBe(0.875);
    expect(candidate.review_actions).toEqual({
      can_requeue: false,
      can_dismiss: true,
      can_verify_now: false,
    });

    const prOpen = reviewQueue.buildTaskItem({
      id: 'task-2',
      status: 'pr_open',
      target_url: '/target/',
      anchor_text: 'target anchor',
    });
    expect(prOpen.review_actions).toEqual({
      can_requeue: false,
      can_dismiss: false,
      can_verify_now: false,
    });

    const legacyStrandedFailure = reviewQueue.buildTaskItem({
      id: 'task-post-pr-failed-legacy',
      status: 'failed',
      target_url: '/target/',
      anchor_text: 'target anchor',
      astro_pr_url: 'https://github.com/wavespestcontrolfl/wavespestcontrol-astro/pull/172',
      pr_branch: 'content/internal-link-target-abc123',
      failure_reason: 'internal_link_verify_link_missing',
    });
    expect(reviewQueue.hasPrLifecycle(legacyStrandedFailure)).toBe(true);
    expect(legacyStrandedFailure.review_actions).toEqual({
      can_requeue: false,
      can_dismiss: false,
      can_verify_now: false,
    });
  });

  test.each(['requeue', 'verify_now'])('decideTask rejects %s with 410 because the robot is retired', async (decision) => {
    db.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ id: 'task-1', status: 'patch_candidate' }),
    });
    await expect(reviewQueue.decideTask('task-1', { decision })).rejects.toMatchObject({
      statusCode: 410,
      isOperational: true,
      message: expect.stringMatching(/retired/i),
    });
  });

  test('normalizes status, limits, and decisions conservatively', () => {
    expect(reviewQueue.normalizeStatus('patch_candidate')).toBe('patch_candidate');
    expect(reviewQueue.normalizeStatus('bad_status')).toBe('all');
    expect(reviewQueue.normalizeLimit('500')).toBe(200);
    expect(reviewQueue.normalizeLimit('0')).toBe(100);
    expect(reviewQueue.normalizeDecision('dismiss')).toBe('dismiss');
    expect(() => reviewQueue.normalizeDecision('approve')).toThrow(/decision must be one of/);
  });
});
