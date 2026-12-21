'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  sendOne: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../services/ops-digest', () => ({
  deliverOpsDigest: jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'n-lawn-1' })),
}));
jest.mock('../services/ops-digest-fall-off', () => ({
  retireIfClean: jest.fn(async () => 0),
}));

const sendgrid = require('../services/sendgrid-mail');
const { deliverOpsDigest } = require('../services/ops-digest');
const { retireIfClean } = require('../services/ops-digest-fall-off');
const {
  runLawnReportPhotoCheck,
  runScheduledTick,
  OPS_KEY,
} = require('../services/lawn-report-photo-check');

const NOW = new Date('2026-12-21T01:17:00Z'); // 8:17 PM ET, Dec 20

function fakeKnex({ hidden = [], missingHero = [], unavailable = [], error = null, onWhere = null } = {}) {
  let callIndex = 0;
  const responses = [hidden, missingHero, unavailable];
  const knex = (table) => {
    const idx = callIndex++;
    const chain = {
      leftJoin: () => chain,
      join: () => chain,
      where: (...args) => {
        if (onWhere) onWhere(table, args);
        return chain;
      },
      whereNotNull: () => chain,
      whereNull: () => chain,
      whereRaw: () => chain,
      groupBy: () => chain,
      havingRaw: () => chain,
      orderBy: () => chain,
      select: () => (error ? Promise.reject(error) : Promise.resolve(responses[idx] || [])),
    };
    return chain;
  };
  knex.raw = (sql) => ({ raw: sql });
  return knex;
}

beforeEach(() => {
  jest.clearAllMocks();
  sendgrid.isConfigured.mockReturnValue(true);
});

describe('runLawnReportPhotoCheck', () => {
  test('clean night retires the standing ops-digest row and posts nothing', async () => {
    const out = await runLawnReportPhotoCheck({ knex: fakeKnex(), now: NOW });

    expect(out).toEqual({ found: 0, hiddenPhotos: 0, missingHero: 0, unavailableRuns: 0 });
    expect(retireIfClean).toHaveBeenCalledWith(OPS_KEY);
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('floors unavailable-run lookback at post-fix deploy timestamp then rolls naturally after 7 days', async () => {
    const runCutoffs = [];
    const capture = (table, args) => {
      if (table === 'lawn_assessment_runs as r' && args[0] === 'r.created_at') {
        runCutoffs.push(args[2].toISOString());
      }
    };

    await runLawnReportPhotoCheck({ knex: fakeKnex({ onWhere: capture }), now: NOW });
    await runLawnReportPhotoCheck({ knex: fakeKnex({ onWhere: capture }), now: new Date('2026-12-30T04:30:00.000Z') });

    expect(runCutoffs).toEqual([
      '2026-12-20T16:12:00.000Z',
      '2026-12-23T04:30:00.000Z',
    ]);
  });

  test('posts one engineering FIX ops-digest row covering hidden photos, missing hero, and AI timeouts', async () => {
    const knex = fakeKnex({
      hidden: [{ id: 'la-hidden-1', service_id: 'svc-1', service_date: '2026-12-19', run_status: 'unavailable', stored_photos: 3 }],
      missingHero: [{ id: 'la-hero-2', service_id: 'svc-2', service_date: '2026-12-19', visible_photos: 2 }],
      unavailable: [{ id: 'run-3', assessment_id: 'la-hidden-1', service_id: 'svc-1', unavailable_reason: 'all_providers_failed', latency_ms: 69900, created_at: '2026-12-20T18:01:00Z' }],
    });

    const out = await runLawnReportPhotoCheck({ knex, now: NOW });

    expect(out).toMatchObject({ found: 3, hiddenPhotos: 1, missingHero: 1, unavailableRuns: 1 });
    expect(retireIfClean).not.toHaveBeenCalled();
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    const arg = deliverOpsDigest.mock.calls[0][0];
    expect(arg).toMatchObject({
      fallOff: true,
      key: OPS_KEY,
      dedupeKey: OPS_KEY,
      refreshOnDedupe: true,
      link: '/admin/lawn-assessments?tab=field',
      count: 3,
      itemKeys: ['hidden:la-hidden-1', 'hero:la-hero-2', 'unavail:run-3'],
    });
    expect(arg.headline.length).toBeLessThanOrEqual(60);
    expect(arg.summary.length).toBeLessThanOrEqual(110);
    expect(arg.summary).toContain('1 AI-unavailable');
    expect(arg.summary).not.toContain('AI-timeout');
    expect(arg.text).toContain('la-hidden-1');
    expect(arg.text).toContain('la-hero-2');
    expect(arg.text).toContain('run-3');
  });

  test('propagates database read errors without retiring any open alert', async () => {
    await expect(
      runLawnReportPhotoCheck({ knex: fakeKnex({ error: new Error('db down') }), now: NOW }),
    ).rejects.toThrow('db down');
    expect(retireIfClean).not.toHaveBeenCalled();
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('email fallback targets internal ops inbox only and throws if mailer is unconfigured', async () => {
    const knex = fakeKnex({
      hidden: [{ id: 'la-h1', service_id: 'svc-1', service_date: '2026-12-19', run_status: 'unavailable', stored_photos: 2 }],
    });
    await runLawnReportPhotoCheck({ knex, now: NOW });
    const { sendEmail } = deliverOpsDigest.mock.calls[0][0];

    await sendEmail();
    expect(sendgrid.sendOne).toHaveBeenCalledWith(expect.objectContaining({
      to: 'contact@wavespestcontrol.com',
      categories: ['ops', OPS_KEY],
    }));

    sendgrid.sendOne.mockRejectedValueOnce(Object.assign(new Error('rejected contact@wavespestcontrol.com'), { status: 403 }));
    await expect(sendEmail()).rejects.toThrow('the email to the ops inbox failed (status 403)');

    sendgrid.isConfigured.mockReturnValue(false);
    await expect(sendEmail()).rejects.toThrow('mailer not configured');
  });

  test('runScheduledTick runs inside runExclusive and logs delivery failures', async () => {
    const logger = require('../services/logger');
    const exclusive = jest.fn((_name, fn) => fn());
    await runScheduledTick(exclusive, async () => ({ found: 0, hiddenPhotos: 0, missingHero: 0, unavailableRuns: 0 }));
    expect(exclusive).toHaveBeenCalledWith(OPS_KEY, expect.any(Function));
    expect(logger.error).not.toHaveBeenCalled();

    await runScheduledTick(exclusive, async () => ({ found: 1, hiddenPhotos: 1, missingHero: 0, unavailableRuns: 0, delivery: { ok: false, error: 'smtp down' } }));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('smtp down'));

    const schedulerSrc = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
    expect(schedulerSrc).toMatch(/cron\.schedule\('30 23 \* \* \*'[\s\S]{0,1200}require\('\.\/lawn-report-photo-check'\)/);
  });
});
