'use strict';

const { uuid } = require('../ib-workflow-fixtures');

/** The buttons only the owner presses. With `params`, the button goes through /execute and an explicit yes; with `input`, it is a card. */
const payouts = async (h) => ({ payouts: (await h.db('stripe_payouts').where({ stripe_payout_id: 'po_test_new' }).select('status', 'amount', 'method')).map((p) => ({ status: p.status, amount: Number(p.amount), method: p.method })) });
const noPayout = async (cast) => { cast.onRetire(async (db) => { await db('stripe_payouts').where({ stripe_payout_id: 'po_test_new' }).del(); await db('stripe_payout_idempotency_attempts').where({ stripe_payout_id: 'po_test_new' }).del(); }); return {}; };
const payOut = (method) => ({ seed: noPayout, params: () => ({ amount: 250 }), stripe: () => [`payouts.create 25000 ${method}`], read: payouts, expect: () => ({ payouts: [{ status: 'pending', amount: 250, method }] }) });

// One priced SiteOne line in the office's cart; `priced` is the store's own total, already answered.
const cartEnv = { GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac', AUTO_ORDER_MAX_PER_ORDER_CENTS: '70000', AUTO_ORDER_MAX_WEEKLY_CENTS: '9000000' };
const storeOrder = ({ priced = null, expected }) => ({
  gates: ['GATE_IB_STORE_ORDERS'], env: cartEnv,
  seed: async (cast) => {
    const s = { product: uuid(), request: uuid(), price: uuid() };
    const { id: vendorId } = await cast.db('vendors').where({ name: 'SiteOne' }).first('id');
    await cast.db('products_catalog').insert({ id: s.product, name: `Fixture Product ${s.product.slice(0, 8)}`, active: true, tech_selectable: true, category: 'Fixture', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
    await cast.db('vendor_pricing').insert({ id: s.price, product_id: s.product, vendor_id: vendorId, vendor_sku: `SKU-${s.product.slice(0, 8)}`, price: 100, price_amount: 100, shipping_cost: 0, tax_rate: 0, quantity: '10 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    const quote = priced && { id: uuid(), count: 1, at: new Date().toISOString(), state: 'ready', vendorId, branchStoreId: null, quantity: 20, totalCents: priced, item: { vendorSku: `SKU-${s.product.slice(0, 8)}`, quantity: 2 } };
    await cast.db('product_restock_requests').insert({ id: s.request, product_id: s.product, status: 'open', source: 'admin_order_screen', requested_quantity: 20, unit: 'fl_oz', metadata: JSON.stringify(quote ? { quote } : {}) });
    cast.onRetire(async (db) => {
      await db('product_restock_requests').where({ id: s.request }).del();
      await db('vendor_pricing').where({ id: s.price }).del();
      await db('products_catalog').where({ id: s.product }).del();
    });
    return s;
  },
  read: async (h, s) => { const { source, metadata } = await h.db('product_restock_requests').where({ id: s.request }).first('source', 'metadata'); return { source, quote: metadata.quote?.state || null, maxCents: metadata.cart?.maxCents || null }; },
  expect: () => expected,
});

// One blog post. The website's repository is a stand-in: the content checks and the commit belong to blog-astro-pipeline.test.js.
const blogPost = (row, standIn, expected) => ({
  gates: ['GATE_IB_BLOG_PUBLISH'], env: { GITHUB_TOKEN: 'stub', ASTRO_REQUIRE_CODEX_REVIEW: 'false', ASTRO_REQUIRE_BRAND_ISOLATION: 'false' },
  seed: async (cast) => {
    const id = uuid();
    const s = { post: { id, title: `Fixture Post ${id.slice(0, 8)}`, slug: `fixture-${id}`, content: 'Fixture text', status: 'draft', ...row } };
    await cast.db('blog_posts').insert(s.post);
    const spies = standIn(cast.db);
    cast.onRetire(async (db) => { spies.forEach((spy) => spy.mockRestore()); await db('blog_posts').where({ id }).del(); });
    return s;
  },
  input: (s) => ({ post: s.post.title }),
  read: (h, s) => h.db('blog_posts').where({ id: s.post.id }).first('status', 'astro_status', 'astro_pr_number', 'publish_claimed_at'),
  expect: () => expected,
});

module.exports = {
  request_standard_payout: payOut('standard'),
  request_instant_payout: payOut('instant'),
  send_payout: {
    ...payOut('standard'), params: undefined, ask: () => 'Send $250 to the bank', gates: ['GATE_IB_PAYOUTS'], input: () => ({ speed: 'standard', amount: 250 }),
  },
  cancel_payout: {
    ask: () => 'Stop the pending payout', gates: ['GATE_IB_PAYOUTS'], input: () => ({}), seed: async (cast) => { await noPayout(cast); await cast.db('stripe_payouts').insert({ stripe_payout_id: 'po_test_new', amount: 250, currency: 'usd', status: 'pending', method: 'standard' }); return {}; },
    stripe: () => ['payouts.cancel po_test_new'], read: payouts, expect: () => ({ payouts: [{ status: 'canceled', amount: 250, method: 'standard' }] }),
  },
  staff_login: {
    gates: ['GATE_IB_STAFF_LOGINS'],
    seed: async (cast) => {
      const id = uuid();
      const s = { staff: { id, name: `Fixture Staff ${id.slice(0, 8)}`, email: `${id}@staff.example.test`, role: 'technician', employment_status: 'active', active: true, auth_token_version: 1 }, next: `new.${id}@staff.example.test` };
      await cast.db('technicians').insert(s.staff);
      cast.onRetire((db) => db('technicians').where({ id }).del());
      return s;
    },
    ask: (s) => `Change the sign-in email for ${s.staff.name} to ${s.next}`, input: (s) => ({ action: 'change_email', staff_id: s.staff.id, email: s.next }),
    read: (h, s) => h.db('technicians').where({ id: s.staff.id }).first('email', 'active', 'role', 'auth_token_version'),
    expect: (s) => ({ email: s.next, active: true, role: 'technician', auth_token_version: 2 }),
  },
  price_store_order: { ...storeOrder({ expected: { source: 'admin_order_screen', quote: 'asked', maxCents: null } }), ask: () => 'Ask SiteOne what the cart costs', input: () => ({ store: 'SiteOne' }) },
  buy_store_order: { ...storeOrder({ priced: 21400, expected: { source: 'cart_order', quote: null, maxCents: 21400 } }), ask: () => 'Buy the SiteOne order', input: () => ({ store: 'SiteOne' }) },
  // The draft is saved beside the issued version; nothing is issued.
  draft_staff_document: {
    gates: ['GATE_CONTROLLED_STAFF_DOCUMENTS'],
    seed: async (cast) => {
      const s = { id: uuid(), title: `Fixture policy ${uuid().slice(0, 8)}` };
      cast.onRetire((db) => db('document_templates').where({ id: s.id }).del());
      await cast.db('document_templates').insert({ id: s.id, template_key: `staff.fixture-${s.id}`, name: s.title, category: 'staff', document_type: 'procedure', audience: 'staff', staff_kind: 'procedure', staff_access: 'staff', status: 'draft' });
      await cast.db('document_template_versions').insert({ template_id: s.id, version_number: 1, title: s.title, body: '## Phones {#phones}\n\nHands free.', staff_metadata: JSON.stringify({ owner_role: null, review_on: null, citations: [], fields: [] }) });
      return s;
    },
    ask: (s) => `In ${s.title} make it hands free only`, input: (s) => ({ document: s.title, edits: [{ old_text: 'Hands free.', new_text: 'Hands free only.' }] }),
    read: (h, s) => h.db('document_template_versions').where({ template_id: s.id }).orderBy('version_number').select('version_number', 'body', 'published_at'),
    expect: () => [{ version_number: 1, body: '## Phones {#phones}\n\nHands free.', published_at: null }, { version_number: 2, body: '## Phones {#phones}\n\nHands free only.', published_at: null }],
  },
  issue_staff_document: {
    gates: ['GATE_CONTROLLED_STAFF_DOCUMENTS'],
    seed: async (cast) => {
      const s = { id: uuid(), title: `Fixture procedure ${uuid().slice(0, 8)}` };
      // An issued version refuses to be deleted, so the made-up one goes with its guard off, in this transaction only.
      cast.onRetire((db) => db.transaction(async (trx) => {
        await trx.raw("SET LOCAL session_replication_role = 'replica'");
        await trx('document_template_versions').where({ template_id: s.id }).del();
        await trx('document_templates').where({ id: s.id }).del();
      }));
      await cast.db('document_templates').insert({ id: s.id, template_key: `staff.fixture-${s.id}`, name: s.title, category: 'staff', document_type: 'procedure', audience: 'staff', staff_kind: 'procedure', staff_access: 'staff', status: 'draft' });
      await cast.db('document_template_versions').insert({ template_id: s.id, version_number: 1, title: s.title, body: '## Phones {#phones}\n\nHands free.',
        staff_metadata: JSON.stringify({ owner_role: 'Owner', review_on: new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10), citations: [], fields: [] }) });
      return s;
    },
    ask: (s) => `Issue ${s.title}`, input: (s) => ({ document: s.title }),
    read: async (h, s) => (await h.db('document_template_versions').where({ template_id: s.id })).map((row) => ({ version: row.version_number, issued: Boolean(row.published_at && row.content_hash) })),
    expect: () => [{ version: 1, issued: true }],
  },
  hold_newsletter: {
    gates: ['GATE_IB_NEWSLETTER_HOLD'], ask: () => 'Hold the newsletter', input: (s) => ({ subject: s.send.subject }),
    seed: async (cast) => {
      const id = uuid();
      const s = { send: { id, subject: `Fixture issue ${id.slice(0, 8)}`, status: 'scheduled', scheduled_for: new Date(Date.now() + 7 * 86400000), proof_approved_at: new Date() } };
      await cast.db('newsletter_sends').insert(s.send);
      cast.onRetire((db) => db('newsletter_sends').where({ id }).del());
      return s;
    },
    read: (h, s) => h.db('newsletter_sends').where({ id: s.send.id }).first('status', 'scheduled_for', 'proof_approved_at', 'sent_at'),
    expect: () => ({ status: 'draft', scheduled_for: null, proof_approved_at: null, sent_at: null }),
  },
  open_blog_preview: {
    ...blogPost({}, (db) => [jest.spyOn(require('../../../services/content-astro/astro-publisher'), 'publishAstro').mockImplementation(async (id) => {
      await db('blog_posts').where({ id }).update({ astro_status: 'pr_open', astro_pr_number: 71 });
      return { pr_number: 71, preview_url: 'https://preview.example.invalid' };
    })], { status: 'draft', astro_status: 'pr_open', astro_pr_number: 71, publish_claimed_at: null }),
    ask: () => 'Make a preview of the fixture post',
  },
  publish_blog_post: {
    ...blogPost({ astro_status: 'pr_open', astro_pr_number: 71, astro_branch_name: 'content/fixture', astro_live_url: 'https://site.example.invalid/fixture' }, () => {
      const gh = require('../../../services/content-astro/github-client');
      return [
        jest.spyOn(gh, 'getPr').mockResolvedValue({ number: 71, state: 'open', merged: false, head: { sha: 'a'.repeat(40), ref: 'content/fixture' } }),
        jest.spyOn(gh, 'getFile').mockResolvedValue({ content: '---\ndomains:\n  - wavespestcontrol.com\n---\nText' }),
        jest.spyOn(gh, 'mergePr').mockResolvedValue({ sha: 'b'.repeat(40) }),
      ];
    }, { status: 'published', astro_status: 'merged', astro_pr_number: 71 }),
    ask: () => 'Make the fixture post live',
  },
  post_to_social: {
    gates: ['GATE_IB_SOCIAL_POST'], ask: (s) => `Post on Facebook: ${s.text}`, input: (s) => ({ text: s.text, places: ['facebook'] }),
    // The page itself is a stand-in: what is posted, and what is kept, is publishToAll's own row.
    seed: async (cast) => {
      const s = { text: `Fixture words ${uuid().slice(0, 8)}` };
      const social = require('../../../services/social-media');
      const spies = [
        jest.spyOn(social, 'assertSocialPublishingReady').mockResolvedValue({ ready: true }),
        jest.spyOn(social, 'publishToAll').mockImplementation(async ({ title, customContent, channels }) => {
          await cast.db('social_media_posts').insert({ title, source_type: 'manual', status: 'published', published_content: JSON.stringify(customContent) });
          return { success: true, platforms: channels.map((platform) => ({ platform, success: true })) };
        }),
      ];
      cast.onRetire(async (db) => { spies.forEach((spy) => spy.mockRestore()); await db('social_media_posts').where({ title: s.text }).del(); });
      return s;
    },
    read: async (h, s) => ({ posts: await h.db('social_media_posts').where({ title: s.text }).select('status', 'published_content') }),
    expect: (s) => ({ posts: [{ status: 'published', published_content: { facebook: s.text } }] }),
  },
  unschedule_social_post: {
    ask: (s) => `Unschedule the post ${s.post.title}`, input: (s) => ({ post: s.post.title }),
    seed: async (cast) => {
      const id = uuid();
      const s = { post: { id, title: `fixture-post-${id.slice(0, 8)}`, source_type: 'series', status: 'scheduled', publish_status: 'pending', scheduled_for: new Date(Date.now() + 7 * 86400000), platforms_posted: JSON.stringify(['gbp']) } };
      await cast.db('social_media_posts').insert(s.post);
      cast.onRetire((db) => db('social_media_posts').where({ id }).del());
      return s;
    },
    read: (h, s) => h.db('social_media_posts').where({ id: s.post.id }).first('status', 'publish_status', 'scheduled_for'),
    expect: () => ({ status: 'draft', publish_status: null, scheduled_for: null }),
  },
  cancel_pending_payout: {
    seed: async (cast) => { await noPayout(cast); await cast.db('stripe_payouts').insert({ stripe_payout_id: 'po_test_new', amount: 250, currency: 'usd', status: 'pending', method: 'standard' }); return {}; },
    params: () => ({ payout_id: 'po_test_new' }), stripe: () => ['payouts.cancel po_test_new'], read: payouts, expect: () => ({ payouts: [{ status: 'canceled', amount: 250, method: 'standard' }] }),
  },
  approve_seo_action: {
    seed: async (cast) => {
      const s = { action: { id: uuid(), url: 'https://fixture.example.invalid/page', issue_type: 'fixture', action_type: 'fixture', approval_status: 'pending', status: 'open' } };
      await cast.db('seo_actions').insert(s.action);
      cast.onRetire(async (db) => { await db('seo_decisions').where({ target_url: s.action.url }).del(); await db('seo_actions').where({ id: s.action.id }).del(); });
      return s;
    },
    params: (s) => ({ action_id: s.action.id }), read: (h, s) => h.db('seo_actions').where({ id: s.action.id }).first('approval_status'), expect: () => ({ approval_status: 'approved' }),
  },
  run_seo_pipeline: {
    // Queued for the worker: the run itself belongs to the pipeline's own tests.
    env: { SEO_PIPELINE_QUEUE_ONLY: 'true' },
    seed: async (cast) => { const s = { since: new Date() }; cast.onRetire((db) => db('seo_pipeline_runs').where('created_at', '>=', s.since).del()); return s; },
    params: () => ({ domain: 'wavespestcontrol.com' }), read: async (h, s) => ({ runs: await h.db('seo_pipeline_runs').where('created_at', '>=', s.since).select('domain', 'status') }),
    expect: () => ({ runs: [{ domain: 'wavespestcontrol.com', status: 'queued' }] }),
  },
};
