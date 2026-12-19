'use strict';

const { _private: M } = require('../models/migrations/20261219043000_estimate_unopened_waves_assessment_cta');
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
});
