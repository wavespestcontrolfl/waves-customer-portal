/**
 * Migration 20261129020000 (Estimate Follow-Up 2.0 — Decisions 2 & 3,
 * owner approved 2026-11-29):
 *   - Part A: widens estimate_followup_rules.params->'eligibleCategories' from
 *     ['pest','lawn'] to the 6 non-termite residential categories, preserving
 *     admin overrides and all other rule params. Reversible in down().
 *   - Part B: updates estimate.engage_gone_quiet & estimate.engage_expiring
 *     subject, opening paragraph, and adds the optional estimate_not_ready_url
 *     link block while preserving ALL existing blocks (#8296 Waves app block,
 *     report-tour videos, Property row, consultation offer, PDF note, FAQ,
 *     Waves signature). Reversible in down() when still active.
 *
 * Includes BOTH fast in-memory unit + real email-template-library render QA
 * tests AND a PostgreSQL suite (auto-discovered in CI server-db via
 * `const SKIP = !process.env.DATABASE_URL`).
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/sendgrid-mail', () => ({
  newsletterGroupId: jest.fn(() => 101),
  serviceGroupId: jest.fn(() => 202),
}));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
jest.mock('../services/estimate-service-lines', () => ({
  inferEstimateServiceLines: jest.fn(),
}));

const path = require('path');
const { randomUUID } = require('crypto');
const knexLib = require('knex');
const { recordAuditEvent } = require('../services/audit-log');
const { inferEstimateServiceLines } = require('../services/estimate-service-lines');
const EmailTemplates = require('../services/email-template-library');
const { followupEmailVars } = require('../services/estimate-followup-copy');
const migration = require('../models/migrations/20261129020000_expand_engage_non_termite_and_copy');
const wordingPart1 = require('../models/migrations/20261124170200_email_wording_followup_lawn_assessment');
const appLineMigration = require('../models/migrations/20261122140000_estimate_followup_copy_words_app_line');
const ruleSeed = require('../models/migrations/20260714000050_estimate_engagement_engine');
const liveWordingFixture = require('./fixtures/email-wording-three-changes-live.json');
const copyAuditBaseline = require('./fixtures/customer-copy-audit-email-baseline.json');

const M = migration._private;

// Build the exact post-20261124170200 live blocks for estimate.engage_gone_quiet
// directly from the production fixture + 20261124170200 transform.
function liveGoneQuietVersion() {
  const pre = liveWordingFixture['estimate.engage_gone_quiet'];
  const plan = wordingPart1._private.PLANS.find((p) => p.key === 'estimate.engage_gone_quiet');
  const next = wordingPart1._private.planVersion(plan, pre);
  if (next.outcome !== 'changed') throw new Error(`expected 20261124170200 fixture to apply: ${next.note}`);
  return {
    subject: next.subject,
    preview_text: pre.preview_text,
    blocks: next.blocks,
    text_body: null,
  };
}

// Build the exact post-20261122140000 live blocks for estimate.engage_expiring
// (including Property row, #8296 Waves app block, PDF note, copy audit).
function liveExpiringVersion() {
  const base = structuredClone(copyAuditBaseline.find((t) => t.template_key === 'estimate.engage_expiring'));
  const blocks = base.blocks;
  // 20260926120100 copy audit patches
  for (const b of blocks) {
    if (Array.isArray(b.items)) {
      b.items = b.items.map((item) => item.replace(
        'We actually show up — same-day service, on time, every time.',
        'We actually show up — inside the arrival window we give you, and same-day service is often available.',
      ));
    }
    if (typeof b.content === 'string') {
      b.content = b.content.replace('it goes straight to our team in Bradenton.', 'it goes straight to our local team.');
    }
  }
  // 20260930090000 Property detail row
  blocks.splice(1, 0, { type: 'details', rows: [{ label: 'Property', value: '{{property_full_address}}' }] });
  // 20261019200000 + 20261019210000 PDF note paragraph right after primary CTA
  const ctaIdx = blocks.findIndex((b) => b.type === 'cta');
  blocks.splice(ctaIdx + 1, 0, { type: 'paragraph', content: '{{estimate_pdf_note}}' });
  // 20261122140000 (#8296) Waves app block right after {{report_video_caption}}
  const withApp = appLineMigration._private.addAppBlocks(blocks);
  if (withApp.outcome !== 'changed') throw new Error('expected #8296 app blocks to insert into engage_expiring');
  return {
    subject: base.subject,
    preview_text: base.preview_text,
    blocks: withApp.blocks,
    text_body: null,
  };
}

// Small in-memory knex stand-in supporting the exact queries the migration runs.
function makeMemoryDb(tables) {
  let seq = 0;
  const parseJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const run = (name, q) => {
    const rows = tables[name] || [];
    const hit = rows.filter((r) => {
      const objMatch = q.filters.every(([k, v]) => r[k] === v);
      const inMatch = q.whereIns.every(([col, vals]) => vals.includes(r[col]));
      const rawMatch = q.rawFilters.every(([sql, bindings]) => {
        if (sql.includes("params->'eligibleCategories' = ?::jsonb")) {
          const cur = parseJson(r.params)?.eligibleCategories;
          return JSON.stringify(cur) === JSON.stringify(JSON.parse(bindings[0]));
        }
        return true;
      });
      return objMatch && inMatch && rawMatch;
    });
    if (q.order) {
      hit.sort((a, b) => (a[q.order[0]] - b[q.order[0]]) * (q.order[1] === 'desc' ? -1 : 1));
    }
    if (q.insert) {
      const row = { id: `id-${++seq}`, ...q.insert };
      rows.push(row);
      return [row];
    }
    if (q.patch) {
      hit.forEach((r) => {
        for (const [k, v] of Object.entries(q.patch)) {
          if (v && v.__rawMerge) {
            const merged = { ...parseJson(r[k]), ...JSON.parse(v.patchJson) };
            r[k] = merged;
          } else {
            r[k] = v;
          }
        }
      });
      return hit.length;
    }
    return hit;
  };
  const db = (name) => {
    const q = { filters: [], whereIns: [], rawFilters: [] };
    const api = {
      where(obj) { q.filters.push(...Object.entries(obj)); return api; },
      whereIn(col, vals) { q.whereIns.push([col, vals]); return api; },
      whereRaw(sql, bindings = []) { q.rawFilters.push([sql, bindings]); return api; },
      forUpdate() { return api; },
      orderBy(col, dir = 'asc') { q.order = [col, dir]; return api; },
      returning() { return api; },
      insert(row) { q.insert = row; return api; },
      update(patch) { q.patch = patch; return api; },
      async first() { return run(name, q)[0]; },
      then(res, rej) { return Promise.resolve().then(() => run(name, q)).then(res, rej); },
    };
    return api;
  };
  db.raw = (sql, bindings = []) => {
    if (sql.includes('params || ?::jsonb')) return { __rawMerge: true, patchJson: bindings[0] };
    return sql;
  };
  db.fn = { now: () => new Date('2026-11-29T02:00:00Z') };
  db.schema = { hasTable: async (name) => name in tables };
  db.transaction = async (cb) => cb(db);
  return db;
}

function seedMemoryTables() {
  const goneQuiet = liveGoneQuietVersion();
  const expiring = liveExpiringVersion();
  const baseAllowed = [
    'first_name', 'customer_portal_url', 'company_phone', 'company_email',
    'service_label', 'category_headline', 'category_hook', 'category_benefit', 'category_question',
    'category_included', 'category_process', 'faq_start', 'faq_terms', 'faq_between_visits', 'faq_price',
    'report_video_preview', 'report_video_url', 'report_video_caption',
    'property_full_address', 'estimate_pdf_note',
  ];
  const tables = {
    estimate_followup_rules: ruleSeed._RULE_SEEDS.map((r, i) => ({
      id: `rule-${i + 1}`,
      rule_key: r.rule_key,
      enabled: true,
      priority: r.priority,
      trigger_type: r.trigger_type,
      template_key: r.template_key,
      params: structuredClone(r.params),
    })),
    email_templates: [
      {
        id: 'tpl-gq',
        template_key: 'estimate.engage_gone_quiet',
        status: 'active',
        active_version_id: 'ver-gq-1',
        allowed_variables: JSON.stringify([...baseAllowed, 'estimate_url', 'consultation_url']),
        required_variables: JSON.stringify(['first_name', 'estimate_url', 'service_label', 'category_question', 'category_benefit', 'category_included']),
        optional_variables: JSON.stringify(['customer_portal_url', 'company_phone', 'company_email', 'consultation_url', 'property_full_address', 'estimate_pdf_note']),
      },
      {
        id: 'tpl-exp',
        template_key: 'estimate.engage_expiring',
        status: 'active',
        active_version_id: 'ver-exp-1',
        allowed_variables: JSON.stringify([...baseAllowed, 'estimate_url', 'estimate_accept_url', 'expires_date']),
        required_variables: JSON.stringify(['first_name', 'estimate_accept_url', 'service_label', 'expires_date', 'category_benefit', 'category_included']),
        optional_variables: JSON.stringify(['customer_portal_url', 'company_phone', 'company_email', 'estimate_url', 'property_full_address', 'estimate_pdf_note']),
      },
    ],
    email_template_versions: [
      {
        id: 'ver-gq-1',
        template_id: 'tpl-gq',
        version_number: 5,
        status: 'active',
        subject: goneQuiet.subject,
        preview_text: goneQuiet.preview_text,
        blocks: JSON.stringify(goneQuiet.blocks),
        text_body: null,
        validation_snapshot: JSON.stringify({ ok: true, source: 'migration:20261124170200' }),
      },
      {
        id: 'ver-exp-1',
        template_id: 'tpl-exp',
        version_number: 4,
        status: 'active',
        subject: expiring.subject,
        preview_text: expiring.preview_text,
        blocks: JSON.stringify(expiring.blocks),
        text_body: null,
        validation_snapshot: JSON.stringify({ ok: true, source: 'migration:20261122140000' }),
      },
    ],
    email_template_fixtures: [
      {
        id: 'fix-gq',
        template_id: 'tpl-gq',
        name: 'Default preview',
        is_default: true,
        payload: JSON.stringify({ first_name: 'Taylor', service_label: 'pest control', estimate_url: 'https://portal.wavespestcontrol.com/estimate/example-token' }),
      },
      {
        id: 'fix-exp',
        template_id: 'tpl-exp',
        name: 'Default preview',
        is_default: true,
        payload: JSON.stringify({ first_name: 'Taylor', service_label: 'pest control', estimate_accept_url: 'https://portal.wavespestcontrol.com/estimate/example-token?intent=accept', expires_date: 'August 1' }),
      },
    ],
    audit_log: [],
  };
  return tables;
}

const activeFor = (tables, key) => {
  const template = tables.email_templates.find((t) => t.template_key === key);
  const version = tables.email_template_versions.find((v) => v.id === template.active_version_id);
  const fixture = tables.email_template_fixtures.find((f) => f.template_id === template.id);
  return {
    template,
    version,
    blocks: JSON.parse(version.blocks),
    fixture: JSON.parse(fixture.payload),
  };
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('migration 20261129020000 — naming & audit invariants', () => {
  test('migration filename <= 57 chars and audit actions <= 96 chars', () => {
    const filename = path.basename(require.resolve('../models/migrations/20261129020000_expand_engage_non_termite_and_copy'));
    expect(filename.length).toBeLessThanOrEqual(57);
    expect(M.AUDIT_PUBLISH_ACTION.length).toBeLessThanOrEqual(96);
    expect(M.AUDIT_REVERT_ACTION.length).toBeLessThanOrEqual(96);
  });
});

describe('Part A: estimate_followup_rules category expansion (Decision 2)', () => {
  test('updates all 7 rules from ["pest","lawn"] to the 6 non-termite residential categories while preserving other params and admin overrides', async () => {
    const tables = seedMemoryTables();
    // Simulate an admin override on one rule (only pest).
    tables.estimate_followup_rules.find((r) => r.rule_key === 'dark_then_return').params.eligibleCategories = ['pest'];
    const db = makeMemoryDb(tables);

    await migration.up(db);

    for (const rule of tables.estimate_followup_rules) {
      if (rule.rule_key === 'dark_then_return') {
        expect(rule.params.eligibleCategories).toEqual(['pest']);
      } else {
        expect(rule.params.eligibleCategories).toEqual(['pest', 'lawn', 'mosquito', 'tree_shrub', 'palm_injection', 'rodent']);
      }
    }
    // Other timing params survive untouched.
    const quiet = tables.estimate_followup_rules.find((r) => r.rule_key === 'viewed_gone_quiet_72h');
    expect(quiet.params.minQuietHours).toBe(72);
    expect(quiet.params.maxQuietHours).toBe(96);
  });

  test('down() reverts rules still at the 6 migrated categories back to ["pest","lawn"] without clobbering later admin edits', async () => {
    const tables = seedMemoryTables();
    const db = makeMemoryDb(tables);

    await migration.up(db);
    // Admin later edits expiring_engaged to only pest + mosquito.
    tables.estimate_followup_rules.find((r) => r.rule_key === 'expiring_engaged').params.eligibleCategories = ['pest', 'mosquito'];

    await migration.down(db);

    for (const rule of tables.estimate_followup_rules) {
      if (rule.rule_key === 'expiring_engaged') {
        expect(rule.params.eligibleCategories).toEqual(['pest', 'mosquito']);
      } else {
        expect(rule.params.eligibleCategories).toEqual(['pest', 'lawn']);
      }
    }
  });
});

describe('Part B: engage_gone_quiet & engage_expiring wording + ?action=not-ready link (Decision 3)', () => {
  test('up() updates subject, opening paragraph, and inserts estimate_not_ready_url link while preserving ALL existing blocks (#8296 app block, report videos, consultation link, PDF note, Property row, FAQ, Waves signature)', async () => {
    const tables = seedMemoryTables();
    const beforeGq = activeFor(tables, 'estimate.engage_gone_quiet').blocks;
    const beforeExp = activeFor(tables, 'estimate.engage_expiring').blocks;
    const db = makeMemoryDb(tables);

    await migration.up(db);

    // 1. estimate.engage_gone_quiet
    const gq = activeFor(tables, 'estimate.engage_gone_quiet');
    expect(gq.version.subject).toBe('Quick question on your {{service_label}} quote');
    expect(gq.blocks[0]).toEqual({
      type: 'paragraph',
      content: 'Hi {{first_name}}, we saw you took a look at your {{service_label}} quote. Most homeowners have one quick question before picking a start day:',
    });
    expect(gq.blocks).toHaveLength(beforeGq.length + 1);
    // Primary CTA -> PDF note -> not-ready link -> consultation link -> no hard feelings
    const gqCtaIdx = gq.blocks.findIndex((b) => b.type === 'cta' && b.url_variable === 'estimate_url');
    expect(gq.blocks[gqCtaIdx + 1]).toEqual({ type: 'paragraph', content: '{{estimate_pdf_note}}' });
    expect(gq.blocks[gqCtaIdx + 2]).toEqual({
      type: 'cta',
      variant: 'link',
      label: 'Need a change or still deciding?',
      url_variable: 'estimate_not_ready_url',
    });
    expect(gq.blocks[gqCtaIdx + 3]).toMatchObject({
      type: 'cta',
      variant: 'link',
      url_variable: 'consultation_url',
      label: 'Rather have us come look first? Book a Waves Assessment →',
    });
    expect(gq.blocks[gqCtaIdx + 4]).toEqual({
      type: 'paragraph',
      content: 'Went another way? Tell us that too. No hard feelings.',
    });
    // Preserved blocks check (#8296 app block, report video, Property row, FAQ, Waves signature)
    const gqJson = JSON.stringify(gq.blocks);
    expect(gqJson).toContain('{{property_full_address}}');
    expect(gqJson).toContain('{{report_video_preview}}');
    expect(gqJson).toContain('{{report_video_caption}}');
    expect(gqJson).toContain('waves-app-tour-poster.jpg');
    expect(gqJson).toContain('Tap to watch the Waves app in action.');
    expect(gqJson).toContain('A few things folks usually ask');
    expect(gqJson).toContain('— The Waves Team');
    // Variable lists + fixture
    expect(JSON.parse(gq.template.allowed_variables)).toContain('estimate_not_ready_url');
    expect(JSON.parse(gq.template.optional_variables)).toContain('estimate_not_ready_url');
    expect(JSON.parse(gq.template.required_variables)).not.toContain('estimate_not_ready_url');
    expect(gq.fixture.estimate_not_ready_url).toBe(M.NOT_READY_FIXTURE_URL);

    // 2. estimate.engage_expiring
    const exp = activeFor(tables, 'estimate.engage_expiring');
    expect(exp.version.subject).toBe('Should I close out your {{service_label}} estimate, {{first_name}}?');
    expect(exp.blocks[0]).toEqual({
      type: 'paragraph',
      content: 'Hi {{first_name}}, your {{service_label}} quote expires on {{expires_date}}. Should we close your file out, or are you still looking to get this handled?',
    });
    expect(exp.blocks).toHaveLength(beforeExp.length + 1);
    const expCtaIdx = exp.blocks.findIndex((b) => b.type === 'cta' && b.url_variable === 'estimate_accept_url');
    expect(exp.blocks[expCtaIdx + 1]).toEqual({ type: 'paragraph', content: '{{estimate_pdf_note}}' });
    expect(exp.blocks[expCtaIdx + 2]).toEqual({
      type: 'cta',
      variant: 'link',
      label: 'Need more time or want a change?',
      url_variable: 'estimate_not_ready_url',
    });
    // Preserved blocks check (#8296 app block, report video, Property row, Waves signature)
    const expJson = JSON.stringify(exp.blocks);
    expect(expJson).toContain('{{property_full_address}}');
    expect(expJson).toContain('{{report_video_preview}}');
    expect(expJson).toContain('{{report_video_caption}}');
    expect(expJson).toContain('waves-app-tour-poster.jpg');
    expect(expJson).toContain('Tap to watch the Waves app in action.');
    expect(expJson).toContain('— The Waves Team');
    expect(JSON.parse(exp.template.allowed_variables)).toContain('estimate_not_ready_url');
    expect(JSON.parse(exp.template.optional_variables)).toContain('estimate_not_ready_url');
    expect(JSON.parse(exp.template.required_variables)).not.toContain('estimate_not_ready_url');
    expect(exp.fixture.estimate_not_ready_url).toBe(M.NOT_READY_FIXTURE_URL);

    // Old versions archived; new versions active; audit recorded
    expect(tables.email_template_versions.find((v) => v.id === 'ver-gq-1').status).toBe('archived');
    expect(tables.email_template_versions.find((v) => v.id === 'ver-exp-1').status).toBe('archived');
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: M.AUDIT_PUBLISH_ACTION,
      metadata: expect.objectContaining({
        rulesUpdated: 7,
        templates: {
          'estimate.engage_gone_quiet': 'published',
          'estimate.engage_expiring': 'published',
        },
      }),
    }));
  });

  test('idempotent: a second up() call changes nothing', async () => {
    const tables = seedMemoryTables();
    const db = makeMemoryDb(tables);

    await migration.up(db);
    const snapshot = JSON.stringify(tables);
    await migration.up(db);
    expect(JSON.stringify(tables)).toBe(snapshot);
  });

  test('down() cleanly reverts both templates to their prior active version when untouched, and preserves admin versions published since', async () => {
    const tables = seedMemoryTables();
    const db = makeMemoryDb(tables);

    await migration.up(db);
    // Simulate an admin publishing a newer version of estimate.engage_expiring after migration.
    const expTpl = tables.email_templates.find((t) => t.template_key === 'estimate.engage_expiring');
    const adminVer = {
      id: 'ver-exp-admin',
      template_id: expTpl.id,
      version_number: 99,
      status: 'active',
      subject: 'Admin custom subject',
      preview_text: 'Admin preview',
      blocks: JSON.stringify([{ type: 'paragraph', content: 'Admin edit' }]),
      text_body: null,
      validation_snapshot: JSON.stringify({ ok: true, source: 'admin' }),
    };
    tables.email_template_versions.push(adminVer);
    expTpl.active_version_id = adminVer.id;

    await migration.down(db);

    // gone_quiet reverts cleanly to ver-gq-1 and drops estimate_not_ready_url from allowlist + fixture.
    const gq = activeFor(tables, 'estimate.engage_gone_quiet');
    expect(gq.version.id).toBe('ver-gq-1');
    expect(gq.version.status).toBe('active');
    expect(gq.version.subject).toBe('One question about your Waves estimate');
    expect(JSON.parse(gq.template.allowed_variables)).not.toContain('estimate_not_ready_url');
    expect(JSON.parse(gq.template.optional_variables)).not.toContain('estimate_not_ready_url');
    expect(gq.fixture.estimate_not_ready_url).toBeUndefined();

    // expiring keeps the admin-published version untouched!
    const exp = activeFor(tables, 'estimate.engage_expiring');
    expect(exp.version.id).toBe('ver-exp-admin');
    expect(exp.version.subject).toBe('Admin custom subject');
  });

  test('admin-edited subject, opening paragraph, or custom text_body skips whole without half-patching', async () => {
    const tables = seedMemoryTables();
    tables.email_template_versions.find((v) => v.id === 'ver-gq-1').subject = 'Admin custom subject';
    tables.email_template_versions.find((v) => v.id === 'ver-exp-1').text_body = 'Custom plain text';
    const db = makeMemoryDb(tables);

    await migration.up(db);

    expect(activeFor(tables, 'estimate.engage_gone_quiet').version.id).toBe('ver-gq-1');
    expect(activeFor(tables, 'estimate.engage_expiring').version.id).toBe('ver-exp-1');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('subject edited since seeding'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('custom plain-text body present'));
  });

  test('render QA across all 6 non-termite residential categories + bundle: renders link when provided and drops cleanly with zero broken HTML when omitted', async () => {
    const tables = seedMemoryTables();
    await migration.up(makeMemoryDb(tables));

    const categories = [
      ['pest', ['pest']],
      ['lawn', ['lawn']],
      ['mosquito', ['mosquito']],
      ['tree_shrub', ['tree_shrub']],
      ['palm_injection', ['palm_injection']],
      ['rodent', ['rodent']],
      ['bundle', ['pest', 'mosquito']],
    ];

    for (const key of ['estimate.engage_gone_quiet', 'estimate.engage_expiring']) {
      const { template, version } = activeFor(tables, key);
      const linkText = key === 'estimate.engage_gone_quiet'
        ? 'Need a change or still deciding?'
        : 'Need more time or want a change?';

      for (const [, laneKeys] of categories) {
        inferEstimateServiceLines.mockReturnValue(laneKeys.map((k) => ({ key: k })));
        const copyVars = followupEmailVars({ id: 'est-1' });
        const basePayload = {
          first_name: 'Taylor',
          estimate_url: 'https://portal.wavespestcontrol.com/estimate/tok-1',
          estimate_accept_url: 'https://portal.wavespestcontrol.com/estimate/tok-1?intent=accept',
          expires_date: 'December 5',
          company_phone: '(941) 297-5749',
          ...copyVars,
        };

        // With estimate_not_ready_url populated -> link renders cleanly.
        const withLink = EmailTemplates.renderTemplate({
          template,
          version,
          payload: { ...basePayload, estimate_not_ready_url: 'https://portal.wavespestcontrol.com/l/notready1' },
        });
        expect(withLink.validation.ok).toBe(true);
        expect(withLink.missingPayload).toEqual([]);
        expect(withLink.html).not.toMatch(/\{\{|\}\}/);
        expect(withLink.text).not.toMatch(/\{\{|\}\}/);
        expect(withLink.html).toContain('https://portal.wavespestcontrol.com/l/notready1');
        expect(withLink.html).toContain(linkText);
        expect(withLink.text).toContain(`${linkText}: https://portal.wavespestcontrol.com/l/notready1`);
        expect(withLink.subject).toContain(copyVars.service_label);
        if (key === 'estimate.engage_expiring') expect(withLink.subject).toContain('Taylor');

        // Without estimate_not_ready_url -> link block drops cleanly (no empty anchor, no broken HTML).
        const withoutLink = EmailTemplates.renderTemplate({
          template,
          version,
          payload: basePayload,
        });
        expect(withoutLink.validation.ok).toBe(true);
        expect(withoutLink.missingPayload).toEqual([]);
        expect(withoutLink.html).not.toContain(linkText);
        expect(withoutLink.text).not.toContain(linkText);
        expect(withoutLink.html).not.toContain('href=""');
        expect(withoutLink.html).not.toMatch(/\{\{|\}\}/);
      }
    }
  });
});

// Auto-discovered by CI `server-db` job via `grep -l 'const SKIP = !process.env.DATABASE_URL'`.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('migration 20261129020000 — PostgreSQL round-trip', () => {
  let db;
  const schema = `engage_non_termite_${randomUUID().replaceAll('-', '')}`;

  beforeAll(async () => {
    db = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await db.raw('CREATE SCHEMA ??', [schema]);
    await db.schema.createTable('audit_log', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.string('actor_type'); t.uuid('actor_id'); t.string('action', 96);
      t.string('resource_type'); t.uuid('resource_id'); t.jsonb('metadata');
      t.string('ip_address'); t.string('user_agent');
    });
    await db.schema.createTable('estimate_followup_rules', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.string('rule_key', 64).notNullable().unique();
      t.boolean('enabled').notNullable().defaultTo(true);
      t.integer('priority').notNullable().defaultTo(100);
      t.string('trigger_type', 32).notNullable();
      t.jsonb('params').notNullable().defaultTo('{}');
      t.string('template_key', 128);
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    });
    await db.schema.createTable('email_templates', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.string('template_key').notNullable().unique();
      t.uuid('active_version_id');
      t.jsonb('allowed_variables'); t.jsonb('optional_variables'); t.jsonb('required_variables');
      t.string('status'); t.string('from_email'); t.string('send_stream');
      t.timestamp('last_published_at'); t.timestamp('updated_at');
    });
    await db.schema.createTable('email_template_versions', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.uuid('template_id').notNullable().references('id').inTable('email_templates');
      t.integer('version_number').notNullable(); t.unique(['template_id', 'version_number']);
      t.string('status'); t.string('subject').notNullable(); t.string('preview_text');
      t.jsonb('blocks'); t.text('text_body'); t.jsonb('validation_snapshot');
      t.timestamp('published_at'); t.timestamp('updated_at');
    });
    await db.schema.createTable('email_template_fixtures', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.uuid('template_id').notNullable().references('id').inTable('email_templates');
      t.string('name'); t.boolean('is_default'); t.jsonb('payload'); t.timestamp('updated_at');
    });
  });

  afterAll(async () => {
    if (db) {
      await db.raw('DROP SCHEMA ?? CASCADE', [schema]);
      await db.destroy();
    }
  });

  test('up() -> idempotent up() -> down() round-trips cleanly against real PostgreSQL JSONB', async () => {
    for (const seed of ruleSeed._RULE_SEEDS) {
      await db('estimate_followup_rules').insert({
        ...seed,
        params: JSON.stringify(seed.params),
      });
    }
    // Custom admin override on one rule must survive both up() and down().
    await db('estimate_followup_rules')
      .where({ rule_key: 'dark_then_return' })
      .update({ params: JSON.stringify({ minDarkDays: 3, fireDelayMinutes: 1, eligibleCategories: ['pest'] }) });

    const gqSeed = liveGoneQuietVersion();
    const expSeed = liveExpiringVersion();
    const shared = [
      'first_name', 'service_label', 'category_question', 'category_benefit', 'category_included',
      'faq_start', 'faq_terms', 'faq_between_visits', 'faq_price',
      'report_video_preview', 'report_video_url', 'report_video_caption',
      'property_full_address', 'estimate_pdf_note',
    ];
    for (const spec of [
      { key: 'estimate.engage_gone_quiet', ver: gqSeed, allowed: [...shared, 'estimate_url', 'consultation_url'], req: ['first_name', 'estimate_url', 'service_label', 'category_question', 'category_benefit', 'category_included'] },
      { key: 'estimate.engage_expiring', ver: expSeed, allowed: [...shared, 'estimate_url', 'estimate_accept_url', 'expires_date'], req: ['first_name', 'estimate_accept_url', 'service_label', 'expires_date', 'category_benefit', 'category_included'] },
    ]) {
      const [tpl] = await db('email_templates').insert({
        template_key: spec.key,
        status: 'active',
        from_email: 'contact@wavespestcontrol.com',
        send_stream: 'service_operational',
        allowed_variables: JSON.stringify(spec.allowed),
        optional_variables: JSON.stringify([]),
        required_variables: JSON.stringify(spec.req),
      }).returning('*');
      const [ver] = await db('email_template_versions').insert({
        template_id: tpl.id,
        version_number: 1,
        status: 'active',
        subject: spec.ver.subject,
        preview_text: spec.ver.preview_text,
        blocks: JSON.stringify(spec.ver.blocks),
        text_body: null,
        validation_snapshot: JSON.stringify({ ok: true }),
      }).returning('*');
      await db('email_templates').where({ id: tpl.id }).update({ active_version_id: ver.id });
      await db('email_template_fixtures').insert({
        template_id: tpl.id,
        name: 'Default preview',
        is_default: true,
        payload: JSON.stringify({ first_name: 'Taylor', service_label: 'pest control' }),
      });
    }

    await migration.up(db);

    const rulesAfterUp = await db('estimate_followup_rules').orderBy('rule_key');
    for (const r of rulesAfterUp) {
      if (r.rule_key === 'dark_then_return') {
        expect(r.params.eligibleCategories).toEqual(['pest']);
      } else {
        expect(r.params.eligibleCategories).toEqual(M.NEW_CATEGORIES);
      }
    }

    const gqTpl = await db('email_templates').where({ template_key: 'estimate.engage_gone_quiet' }).first();
    const gqVer = await db('email_template_versions').where({ id: gqTpl.active_version_id }).first();
    expect(gqVer.subject).toBe('Quick question on your {{service_label}} quote');
    expect(gqTpl.optional_variables).toContain('estimate_not_ready_url');

    // Second up() is idempotent.
    const verCountBefore = (await db('email_template_versions')).length;
    await migration.up(db);
    expect((await db('email_template_versions')).length).toBe(verCountBefore);

    // down() cleanly restores both rules and templates.
    await migration.down(db);
    const rulesAfterDown = await db('estimate_followup_rules').orderBy('rule_key');
    for (const r of rulesAfterDown) {
      if (r.rule_key === 'dark_then_return') {
        expect(r.params.eligibleCategories).toEqual(['pest']);
      } else {
        expect(r.params.eligibleCategories).toEqual(M.OLD_CATEGORIES);
      }
    }
    const gqTplDown = await db('email_templates').where({ template_key: 'estimate.engage_gone_quiet' }).first();
    const gqVerDown = await db('email_template_versions').where({ id: gqTplDown.active_version_id }).first();
    expect(gqVerDown.subject).toBe('One question about your Waves estimate');
    expect(gqTplDown.optional_variables).not.toContain('estimate_not_ready_url');
  });
});
