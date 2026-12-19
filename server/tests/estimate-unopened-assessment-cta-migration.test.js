'use strict';

const { _private: M } = require('../models/migrations/20261219043000_estimate_unopened_waves_assessment_cta');
const reapply = require('../models/migrations/20261219050500_estimate_unopened_waves_assessment_cta_reapply');
const { renderTemplate, validationFor } = require('../services/email-template-library');

const LIVE_STYLE_BLOCKS = [
  { type: 'heading', content: '{{category_headline}}' },
  { type: 'paragraph', content: 'Hi {{first_name}}, we sent over your {{service_label}} estimate.' },
  { type: 'cta', label: 'View my estimate', url_variable: 'estimate_url' },
  { type: 'paragraph', content: '{{estimate_pdf_note}}' },
  { type: 'cta', label: 'How we treat your home — products & safety', url: 'https://www.wavespestcontrol.com/products-and-safety' },
  { type: 'signature', content: '— The Waves Team' },
];

describe('migration 20261219043000_estimate_unopened_waves_assessment_cta', () => {
  test('anchors immediately after {{estimate_pdf_note}} below the primary estimate_url CTA', () => {
    expect(M.primaryCtaAnchorIndex(LIVE_STYLE_BLOCKS)).toBe(3);
  });

  test('falls back to primary CTA index when no PDF note follows', () => {
    const withoutPdf = LIVE_STYLE_BLOCKS.filter((b) => b.content !== '{{estimate_pdf_note}}');
    expect(M.primaryCtaAnchorIndex(withoutPdf)).toBe(2);
  });

  test('uses exact owner-approved Waves Assessment copy (never free inspection / free consultation)', () => {
    expect(M.LINK_LABEL).toBe('Rather have us come look first? Book a Waves Assessment →');
    expect(M.LINK_LABEL.toLowerCase()).not.toMatch(/free (inspection|consultation)/);
  });

  test('renders link when consultation_url is present and omits cleanly when blank', () => {
    const anchor = M.primaryCtaAnchorIndex(LIVE_STYLE_BLOCKS);
    const nextBlocks = [...LIVE_STYLE_BLOCKS];
    nextBlocks.splice(anchor + 1, 0, {
      type: 'cta',
      variant: 'link',
      label: M.LINK_LABEL,
      url_variable: M.NEW_VARIABLE,
    });
    expect(M.alreadyHasConsultationLink(nextBlocks)).toBe(true);

    const template = {
      template_key: M.TEMPLATE_KEY,
      allowed_variables: ['first_name', 'service_label', 'category_headline', 'estimate_url', 'estimate_pdf_note', M.NEW_VARIABLE],
      required_variables: ['first_name', 'estimate_url'],
      purpose: 'transactional',
    };
    const version = {
      subject: 'Your Waves estimate is ready',
      preview_text: 'Quick follow up on your estimate',
      blocks: nextBlocks,
      text_body: '',
    };
    expect(validationFor(template, { ...version, blocks: JSON.stringify(nextBlocks) }).ok).toBe(true);

    const withOffer = renderTemplate({
      template,
      version,
      payload: {
        first_name: 'Jordan',
        service_label: 'Quarterly Pest Control',
        category_headline: 'Your pest estimate',
        estimate_url: 'https://example.test/e',
        estimate_pdf_note: 'PDF attached.',
        consultation_url: 'https://example.test/assess',
      },
    });
    expect(withOffer.html).toContain('Rather have us come look first? Book a Waves Assessment');
    expect(withOffer.html).toContain('https://example.test/assess');

    const withoutOffer = renderTemplate({
      template,
      version,
      payload: {
        first_name: 'Jordan',
        service_label: 'Quarterly Pest Control',
        category_headline: 'Your pest estimate',
        estimate_url: 'https://example.test/e',
        estimate_pdf_note: 'PDF attached.',
        consultation_url: '',
      },
    });
    expect(withoutOffer.html).not.toContain('Rather have us come look first? Book a Waves Assessment');
  });

  test('reapply migration (20261219050500) publishes, rolls back on down(), and republishes on second up()', async () => {
    const template = {
      id: 'tpl-1',
      template_key: M.TEMPLATE_KEY,
      allowed_variables: ['first_name', 'service_label', 'category_headline', 'estimate_url', 'estimate_pdf_note'],
      optional_variables: ['estimate_pdf_note'],
      required_variables: ['first_name', 'estimate_url'],
      active_version_id: 'v-1',
      purpose: 'transactional',
    };
    const versions = [{
      id: 'v-1',
      template_id: 'tpl-1',
      version_number: 1,
      status: 'active',
      subject: 'Your Waves estimate',
      preview_text: 'Quick follow up',
      blocks: LIVE_STYLE_BLOCKS,
      text_body: '',
      validation_snapshot: {},
    }];
    let nextId = 2;
    const makeTrx = () => {
      const trx = (table) => {
        const st = { where: {}, whereRaw: null };
        const q = {
          where(w) { Object.assign(st.where, w || {}); return q; },
          forUpdate() { return q; },
          max() { st.isMax = true; return q; },
          first() {
            if (table === 'email_templates') return Promise.resolve(st.where.template_key === template.template_key ? { ...template } : null);
            if (table === 'email_template_versions' && st.isMax) return Promise.resolve({ max: Math.max(...versions.map((v) => v.version_number)) });
            if (table === 'email_template_versions') return Promise.resolve(versions.find((v) => v.id === st.where.id) || null);
            return Promise.resolve(null);
          },
          update(patch) {
            if (table === 'email_templates') Object.assign(template, patch);
            if (table === 'email_template_versions') {
              versions.filter((v) => (st.where.id ? v.id === st.where.id : v.status === st.where.status))
                .forEach((v) => Object.assign(v, patch));
            }
            return Promise.resolve(1);
          },
          insert(row) {
            if (table === 'email_template_versions') {
              const id = `v-${nextId++}`;
              versions.push({ ...row, id, blocks: typeof row.blocks === 'string' ? JSON.parse(row.blocks) : row.blocks });
              return { returning: () => Promise.resolve([{ id }]) };
            }
            return { returning: () => Promise.resolve([{ id: 'audit-1' }]) };
          },
        };
        return q;
      };
      trx.schema = { hasTable: async (t) => t === 'email_templates' || t === 'email_template_versions' };
      return trx;
    };
    const trx = makeTrx();
    const knex = { schema: trx.schema, transaction: async (fn) => fn(trx) };

    // First up() publishes consultation_url
    await reapply.up(knex);
    const activeAfterUp1 = versions.find((v) => v.id === template.active_version_id);
    expect(M.alreadyHasConsultationLink(activeAfterUp1.blocks)).toBe(true);
    expect(reapply._private.MIGRATION).toBe('20261219050500');

    // down() restores v-1
    await reapply.down(knex);
    expect(template.active_version_id).toBe('v-1');

    // Second up() republishes consultation_url (content-based, never skipped by archived marker)
    await reapply.up(knex);
    const activeAfterUp2 = versions.find((v) => v.id === template.active_version_id);
    expect(activeAfterUp2.id).not.toBe('v-1');
    expect(M.alreadyHasConsultationLink(activeAfterUp2.blocks)).toBe(true);
  });
});
