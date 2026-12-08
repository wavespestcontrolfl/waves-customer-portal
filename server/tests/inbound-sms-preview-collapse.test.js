'use strict';

// Guard tests for collapsing line breaks in inbound SMS Bell previews & pushes
// while preserving the full multi-line original text in detail (owner ruling 2026-12-07).

const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
const NotificationService = require('../services/notification-service');

describe('inbound_sms multiline preview collapse', () => {
  test('sms_reply trigger collapses newlines into single-line body and preserves multiline detail', () => {
    const raw = 'Hi Waves,\n\nI was wondering if you could come Thursday morning instead of Friday?';
    const built = TRIGGER_REGISTRY.sms_reply.build({
      fromName: 'Jordan Fixture',
      fromPhone: '+19415550111',
      message: raw,
      threadId: 'cust-1',
    });
    expect(built.body).toBe('Hi Waves, I was wondering if you could come Thursday morning instead of Friday?');
    expect(built.body).not.toMatch(/[\r\n]/);
    expect(built.detail).toBe(raw);
  });

  test('sms_reply trigger leaves short single-line SMS without detail', () => {
    const built = TRIGGER_REGISTRY.sms_reply.build({
      fromName: 'Jordan Fixture',
      fromPhone: '+19415550111',
      message: 'Sounds good, see you then.',
      threadId: 'cust-1',
    });
    expect(built.body).toBe('Sounds good, see you then.');
    expect(built.detail).toBeUndefined();
  });

  test('normalizeAdminNotificationText collapses multiline inbound_sms body instead of cutting at line 1', () => {
    const { normalizeAdminNotificationText } = NotificationService._private;
    const raw = 'Hi Waves,\n\nCan we move our exterior spray to next Tuesday afternoon? We have painters outside all Monday morning and want the yard clear.';
    const out = normalizeAdminNotificationText({
      category: 'inbound_sms',
      title: 'SMS from Jordan Fixture',
      body: raw,
      detail: null,
    });
    expect(out.body).not.toBe('Hi Waves…');
    expect(out.body).not.toMatch(/[\r\n]/);
    expect(out.body).toContain('Can we move our exterior spray');
    expect(out.detail).toContain(raw);
  });
});
