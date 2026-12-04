/**
 * Unit tests for server/services/purchase-receipts/vendor-parsers.js
 * Covers real-format email fixtures for DoMyOwn, Gemplers, Home Depot,
 * Sticker Mule, and TIPCO, plus missing-companion and malformed-email guards.
 */
const {
  EXTRA_VENDOR_CUTOFF,
  isExtraVendorReceiptEmail,
  parseExtraVendorEmail,
} = require('../services/purchase-receipts/vendor-parsers');

describe('purchase-receipts/vendor-parsers', () => {
  test('EXTRA_VENDOR_CUTOFF is set to prevent replaying pre-launch orders', () => {
    expect(EXTRA_VENDOR_CUTOFF.toISOString()).toBe('2026-12-04T12:00:00.000Z');
  });

  describe('DoMyOwn', () => {
    const shipped = {
      id: 'dmo-ship-1',
      from_address: 'support@domyown.com',
      subject: 'Your Order has Shipped!',
      body_text: [
        'Shipping Confirmation',
        '*Order ID:* 20570287 *Shipment ID:* 57273462 *Date Ordered:* 11/27/2026',
        '*This shipment contains:*',
        'Antapex WSG Insecticide - CASE (4 x 200g Jars)',
        'Other Items That May Interest You',
      ].join('\n'),
    };
    const confirmation = {
      id: 'dmo-conf-1',
      from_address: 'support@domyown.com',
      subject: 'Order Confirmation',
      body_text: [
        'Order Confirmation #20570287',
        '*Order #:* 20570287',
        'Shipment 1 of 1: *Free Standard Shipping*',
        'Antapex WSG Insecticide - CASE (4 x 200g Jars)',
        '*2 x case (4 x 200g jars)*',
        '$225.00 $450.00',
      ].join('\n'),
    };

    test('triggers on shipped email and pairs exact quantity from Order Confirmation', () => {
      expect(isExtraVendorReceiptEmail(shipped)).toBe(true);
      expect(isExtraVendorReceiptEmail(confirmation)).toBe(false);
      const res = parseExtraVendorEmail(shipped, [confirmation]);
      expect(res.spec.vendor).toBe('domyown');
      expect(res.parsed).toEqual({
        orderNumber: '20570287',
        shipmentId: '57273462',
        shipmentKey: '57273462',
        items: [{ title: 'Antapex WSG Insecticide - CASE (4 x 200g Jars)', quantity: 2 }],
      });
    });

    test('sets quantity to null (held as unverified) when companion confirmation is missing', () => {
      const res = parseExtraVendorEmail(shipped, []);
      expect(res.parsed.items).toEqual([
        { title: 'Antapex WSG Insecticide - CASE (4 x 200g Jars)', quantity: null },
      ]);
    });
  });

  describe('Gemplers', () => {
    const shipped = {
      id: 'gmp-ship-1',
      from_address: 'customerservice@gemplers.com',
      subject: 'Your Gemplers order is on its way',
      body_text: '',
      body_html: '<p>Your order Sales Order #SO5096093 shipped on 12/05/2026. Please see attachment.</p>',
    };
    const confirmation = {
      id: 'gmp-conf-1',
      from_address: 'customerservice@gemplers.com',
      subject: 'Order #666365 confirmed',
      body_text: '',
      body_html: '<div>Order summary</div><div>Universal Pesticide Application Signs &times; 26</div><div>Item # 127544.</div><div>Subtotal $348.14</div>',
    };

    test('pairs single recent confirmation when web order and sales order numbers differ', () => {
      expect(isExtraVendorReceiptEmail(shipped)).toBe(true);
      const res = parseExtraVendorEmail(shipped, [confirmation]);
      expect(res.spec.vendor).toBe('gemplers');
      expect(res.parsed).toEqual({
        orderNumber: 'SO5096093',
        shipmentId: 'SO5096093',
        shipmentKey: 'SO5096093',
        items: [{ title: 'Universal Pesticide Application Signs', quantity: 26 }],
      });
    });

    test('returns empty items (held as no_items) when multiple unrelated confirmations exist', () => {
      const res = parseExtraVendorEmail(shipped, [confirmation, { ...confirmation, id: 'gmp-conf-2', subject: 'Order #666366 confirmed' }]);
      expect(res.parsed.items).toEqual([]);
    });
  });

  describe('Home Depot', () => {
    const delivered = {
      id: 'hd-del-1',
      from_address: 'homedepot@order.homedepot.com',
      subject: 'Order # WH41048304 Delivered: Let us know how we did!',
      body_text: '',
      body_html: '<p>Order # WH41048304 Your package was delivered today.</p>',
    };
    const shipped = {
      id: 'hd-ship-1',
      from_address: 'homedepot@order.homedepot.com',
      subject: 'Order # WH41048304 Shipped: Your order is on its way, Adam!',
      body_text: '',
      body_html: '<p>Delivery by: UPS Tracking #: 1Z0888D40301953767 PULMIC 16.4 ft. Telescopic Sprayer Wand SKU #1016068737 Internet #342699520 Qty: 1 $179.99</p>',
    };

    test('pairs Delivered email with matching Shipped email by order number', () => {
      expect(isExtraVendorReceiptEmail(delivered)).toBe(true);
      expect(isExtraVendorReceiptEmail(shipped)).toBe(false);
      const res = parseExtraVendorEmail(delivered, [shipped]);
      expect(res.spec.vendor).toBe('homedepot');
      expect(res.parsed).toEqual({
        orderNumber: 'WH41048304',
        shipmentId: '1Z0888D40301953767',
        shipmentKey: '1Z0888D40301953767',
        items: [{ title: 'PULMIC 16.4 ft. Telescopic Sprayer Wand', quantity: 1 }],
      });
    });
  });

  describe('Sticker Mule', () => {
    const arrived = {
      id: 'sm-arr-1',
      from_address: 'help@stickermule.com',
      subject: 'Your order R625853227 arrived!',
      body_text: 'Hi Waves Pest, Your order arrived!',
      body_html: `<script type="application/ld+json">${JSON.stringify({
        '@context': 'http://schema.org',
        '@type': 'ParcelDelivery',
        trackingNumber: '1Z800E890329916350',
        itemShipped: [{ '@type': 'Product', name: 'Custom 4" x 5" Rounded corner stickers pack of 500' }],
        partOfOrder: { '@type': 'Order', orderNumber: 'R625853227' },
      })}</script>`,
    };

    test('parses ParcelDelivery JSON-LD directly from arrived email', () => {
      expect(isExtraVendorReceiptEmail(arrived)).toBe(true);
      const res = parseExtraVendorEmail(arrived);
      expect(res.spec.vendor).toBe('stickermule');
      expect(res.parsed).toEqual({
        orderNumber: 'R625853227',
        shipmentId: '1Z800E890329916350',
        shipmentKey: '1Z800E890329916350',
        items: [{ title: 'Custom 4" x 5" Rounded corner stickers pack of 500', quantity: 1 }],
      });
    });
  });

  describe('TIPCO', () => {
    const delivered = {
      id: 'tp-del-1',
      from_address: 'info@tipco.green',
      subject: 'A shipment from order #8241 has been delivered',
      body_text: [
        'Order #8241',
        'UPS® tracking number: 1ZHY52650312995832',
        'Items in this shipment',
        '----------------------',
        'Flow Zone soil injector Kit × 1',
        'If you have any questions, reply to this email',
      ].join('\n'),
    };

    test('parses Shopify delivery email items and tracking number', () => {
      expect(isExtraVendorReceiptEmail(delivered)).toBe(true);
      const res = parseExtraVendorEmail(delivered);
      expect(res.spec.vendor).toBe('tipco');
      expect(res.parsed).toEqual({
        orderNumber: '8241',
        shipmentId: '1ZHY52650312995832',
        shipmentKey: '1ZHY52650312995832',
        items: [{ title: 'Flow Zone soil injector Kit', quantity: 1 }],
      });
    });
  });

  test('ignores unrelated marketing emails from vendor domains', () => {
    expect(isExtraVendorReceiptEmail({
      from_address: 'domyown@e.domyown.com',
      subject: 'What to Do About Winter Weeds',
    })).toBe(false);
    expect(isExtraVendorReceiptEmail({
      from_address: 'help@stickermule.com',
      subject: 'Claim $10 off your first order',
    })).toBe(false);
  });
});
