/**
 * Email shared tool subset — loaded into every admin context so any page can
 * read the inbox and respond to an email (not just the Email page).
 * Mirrors the comms read-only subset contract in
 * intelligence-bar-create-customer.test.js.
 */

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn();
  fn.raw = jest.fn();
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { EMAIL_TOOLS, EMAIL_SHARED_TOOLS, executeEmailTool, classifyEmailDeliveryStatus } = require('../services/intelligence-bar/email-tools');
const { UI_GATED_WRITE_TOOL_NAMES } = require('../services/intelligence-bar/write-gates');
const db = require('../models/db');

describe('email shared tool subset', () => {
  test('exposes inbox read + reply tools and excludes inbox management', () => {
    const names = EMAIL_SHARED_TOOLS.map(t => t.name);
    expect(names.sort()).toEqual([
      'draft_email_reply',
      'get_email_thread',
      'get_inbox_summary',
      'reply_via_sms',
      'search_emails',
      'send_email_reply',
    ]);
    // Email-page-only management tools never ride along to other contexts
    expect(names).not.toContain('get_vendor_invoices');
    expect(names).not.toContain('get_email_stats');
    expect(names).not.toContain('get_blocked_senders');
    expect(names).not.toContain('block_sender');
    // Every shared tool is a real email tool object, not a copy
    const all = new Set(EMAIL_TOOLS.map(t => t.name));
    for (const name of names) expect(all.has(name)).toBe(true);
  });

  test('every write in the shared subset is UI-confirm gated', () => {
    // Sharing these across contexts must not create an unconfirmed send path:
    // the reply writes stay behind the pending-action card everywhere.
    expect(UI_GATED_WRITE_TOOL_NAMES.has('send_email_reply')).toBe(true);
    expect(UI_GATED_WRITE_TOOL_NAMES.has('reply_via_sms')).toBe(true);
  });
});

describe('classifyEmailDeliveryStatus & draft labeling', () => {
  test('classifies Gmail DRAFT, SENT, SENT+INBOX self-mail, INBOX, JSON string, Postgres text[], and empty labels', () => {
    expect(classifyEmailDeliveryStatus(['DRAFT'])).toEqual({ is_draft: true, delivery_status: 'draft_snapshot' });
    expect(classifyEmailDeliveryStatus(['SENT'])).toEqual({ is_draft: false, delivery_status: 'sent' });
    expect(classifyEmailDeliveryStatus(['SENT', 'INBOX'])).toEqual({ is_draft: false, delivery_status: 'received' });
    expect(classifyEmailDeliveryStatus(['SENT', 'INBOX'], {
      from_address: 'Waves <contact@wavespestcontrol.com>',
      to_address: 'customer@example.test',
      cc_address: 'contact@wavespestcontrol.com',
      bcc_address: '',
    })).toEqual({ is_draft: false, delivery_status: 'sent' });
    expect(classifyEmailDeliveryStatus(['SENT', 'INBOX'], {
      from_address: 'Waves <contact@wavespestcontrol.com>',
      to_address: 'contact@wavespestcontrol.com',
      cc_address: '',
      bcc_address: '',
    })).toEqual({ is_draft: false, delivery_status: 'received' });
    expect(classifyEmailDeliveryStatus(['SENT', 'INBOX'], {
      from_address: 'Waves <contact@wavespestcontrol.com>',
      to_address: 'contact@wavespestcontrol.com',
      cc_address: null,
      bcc_address: null,
    })).toEqual({ is_draft: false, delivery_status: 'unknown' });
    expect(classifyEmailDeliveryStatus(['SENT'], {
      from_address: 'Waves <contact@wavespestcontrol.com>',
      to_address: 'contact@wavespestcontrol.com',
      cc_address: '',
      bcc_address: '',
    })).toEqual({ is_draft: false, delivery_status: 'received' });
    expect(classifyEmailDeliveryStatus(['SENT'], {
      from_address: 'Waves <contact@wavespestcontrol.com>',
      to_address: 'contact@wavespestcontrol.com',
      cc_address: null,
      bcc_address: null,
    })).toEqual({ is_draft: false, delivery_status: 'unknown' });
    expect(classifyEmailDeliveryStatus(['SENT'], {
      from_address: 'Waves <contact@wavespestcontrol.com>',
      to_address: 'customer@example.test',
      cc_address: null,
      bcc_address: null,
    })).toEqual({ is_draft: false, delivery_status: 'sent' });
    expect(classifyEmailDeliveryStatus(['SENT'], {
      from_address: 'Waves <contact@wavespestcontrol.com>',
      to_address: 'contact@wavespestcontrol.com',
      cc_address: '',
      bcc_address: 'customer@example.test',
    })).toEqual({ is_draft: false, delivery_status: 'sent' });
    expect(classifyEmailDeliveryStatus(['DRAFT', 'SENT'])).toEqual({ is_draft: false, delivery_status: 'sent' });
    expect(classifyEmailDeliveryStatus(['DRAFT', 'SENT', 'INBOX'])).toEqual({ is_draft: false, delivery_status: 'received' });
    expect(classifyEmailDeliveryStatus(['INBOX', 'IMPORTANT'])).toEqual({ is_draft: false, delivery_status: 'received' });
    expect(classifyEmailDeliveryStatus('["DRAFT"]')).toEqual({ is_draft: true, delivery_status: 'draft_snapshot' });
    expect(classifyEmailDeliveryStatus('{DRAFT}')).toEqual({ is_draft: true, delivery_status: 'draft_snapshot' });
    expect(classifyEmailDeliveryStatus(null)).toEqual({ is_draft: false, delivery_status: 'unknown' });
  });

  test('get_email_thread flags historical Gmail draft snapshots instead of presenting them as sent replies', async () => {
    const threadRows = [
      {
        id: 'e1', from_name: 'Sample Customer', from_address: 'sample@example.test',
        to_address: 'contact@wavespestcontrol.com', subject: 'Estimate EST-2026-9999',
        body_text: 'Accepted start asap', received_at: '2026-12-04T18:51:29Z',
        classification: 'lead_inquiry', has_attachments: false, customer_id: 'c1',
        label_ids: ['INBOX', 'IMPORTANT'], auto_action: 'lead_created',
      },
      {
        id: 'e2', from_name: null, from_address: 'contact@wavespestcontrol.com',
        to_address: 'sample@example.test', subject: 'Re: Estimate EST-2026-9999',
        body_text: '', received_at: '2026-12-04T18:52:10Z',
        classification: null, has_attachments: false, customer_id: null,
        label_ids: ['DRAFT'], auto_action: 'outbound_skipped',
      },
      {
        id: 'e3', from_name: 'Waves Office', from_address: 'contact@wavespestcontrol.com',
        to_address: 'contact@wavespestcontrol.com', cc_address: '', bcc_address: '',
        subject: '[EA-1] Self control note',
        body_text: 'approved', received_at: '2026-12-04T18:55:00Z',
        classification: null, has_attachments: false, customer_id: null,
        label_ids: ['SENT', 'INBOX'], auto_action: null,
      },
    ];
    db.mockImplementation((table) => {
      if (table === 'emails') {
        return {
          where: () => ({
            orderBy: () => ({
              select: async () => threadRows,
            }),
          }),
        };
      }
      if (table === 'email_attachments') {
        return { whereIn: () => ({ select: async () => [] }) };
      }
      throw new Error(`unexpected table ${table}`);
    });

    const out = await executeEmailTool('get_email_thread', { thread_id: 'th-1' }, {});
    expect(out.message_count).toBe(3);
    expect(out.messages[0]).toMatchObject({ id: 'e1', is_draft: false, delivery_status: 'received' });
    expect(out.messages[1]).toMatchObject({ id: 'e2', is_draft: true, delivery_status: 'draft_snapshot', auto_action: 'outbound_skipped' });
    expect(out.messages[2]).toMatchObject({ id: 'e3', is_draft: false, delivery_status: 'received' });
  });

  const readThread = async (rows) => {
    db.mockImplementation((table) => (table === 'emails'
      ? { where: () => ({ orderBy: () => ({ select: async () => rows }) }) }
      : { whereIn: () => ({ select: async () => [] }) }));
    return (await executeEmailTool('get_email_thread', { thread_id: 'th-2' }, {})).messages;
  };

  test('get_email_thread reads the designed version when an email has no plain text', async () => {
    const [designed, blank] = await readThread([
      { id: 'h1', body_text: ' ', body_html: '<style>p{color:red}</style><p>Order 1234 is ready</p>', snippet: 'Order' },
      { id: 'h2', body_text: null, body_html: null, snippet: 'Only a preview' },
    ]);
    expect(designed).toMatchObject({ body_text: 'Order 1234 is ready', body_cut: false });
    expect(designed).not.toHaveProperty('body_html');
    expect(blank.body_text).toBe('Only a preview');
  });

  test('get_email_thread says when it cut an email, and a long thread shares the room', async () => {
    const long = (id) => ({ id, body_text: 'x'.repeat(13000) });
    const [one] = await readThread([long('l1')]);
    expect([one.body_text.length, one.body_cut]).toEqual([12000, true]);
    const ten = await readThread(Array.from({ length: 10 }, (_, n) => long(`t${n}`)));
    expect(ten.map((m) => m.body_text.length)).toEqual(Array(10).fill(6000));
    const many = await readThread(Array.from({ length: 50 }, (_, n) => long(`m${n}`)));
    expect(many[0].body_text).toHaveLength(2000);
  });

  test('get_email_thread drops long links before it cuts any words', async () => {
    const link = `https://click.example.com/?qs=${'a1'.repeat(215)}`;
    const items = Array.from({ length: 40 }, (_, n) => `<p><a href="${link}">Product ${n + 1}</a> $10.00</p>`).join('');
    const [order] = await readThread([{ id: 'o1', body_text: null, body_html: `${items}<p>Order total $400.00</p>` }]);
    expect(order.body_text).toContain('Product 40 ([long link removed]');
    expect(order.body_text).toContain('Order total $400.00');
    expect(order.body_text).not.toContain('a1a1');
    expect(order.body_cut).toBe(false);
    const [short] = await readThread([{ id: 'o2', body_text: `See ${link}` }]);
    expect(short.body_text).toBe(`See ${link}`);
  });
});
