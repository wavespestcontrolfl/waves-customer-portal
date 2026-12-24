'use strict';

const { uuid } = require('../ib-workflow-fixtures');

/** The buttons only the owner presses. With `params`, the button goes through /execute and an explicit yes; with `input`, it is a card. */
const payouts = async (h) => ({ payouts: (await h.db('stripe_payouts').where({ stripe_payout_id: 'po_test_new' }).select('status', 'amount', 'method')).map((p) => ({ status: p.status, amount: Number(p.amount), method: p.method })) });
const noPayout = async (cast) => { cast.onRetire(async (db) => { await db('stripe_payouts').where({ stripe_payout_id: 'po_test_new' }).del(); await db('stripe_payout_idempotency_attempts').where({ stripe_payout_id: 'po_test_new' }).del(); }); return {}; };
const payOut = (method) => ({ seed: noPayout, params: () => ({ amount: 250 }), stripe: () => [`payouts.create 25000 ${method}`], read: payouts, expect: () => ({ payouts: [{ status: 'pending', amount: 250, method }] }) });

// One priced SiteOne line in the office's cart; `priced` is the store's own total, already answered.
const cartEnv = { GATE_OFFICE_CART_ORDERS: 'true', GATE_AUTO_ORDER: 'true', GATE_AUTO_ORDER_SITEONE: 'true', SITEONE_ORDER_RUNNER: 'mac', AUTO_ORDER_MAX_PER_ORDER_CENTS: '70000', AUTO_ORDER_MAX_MONTHLY_CENTS: '9000000' };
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
