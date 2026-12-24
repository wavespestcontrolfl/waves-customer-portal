/**
 * Unit tests for server/services/purchase-receipts/vendor-parsers.js
 * Covers real-format email fixtures for DoMyOwn, Gemplers, Home Depot,
 * Sprayer Depot, Sticker Mule, and TIPCO, plus split-shipment, dimension, and pairing guards.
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

    test('triggers on shipped email and pairs exact quantity from single-shipment confirmation', () => {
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

    test('holds quantity as null on multi-shipment confirmation so split shipments cannot double-count', () => {
      const splitConf = { ...confirmation, body_text: confirmation.body_text.replace('Shipment 1 of 1', 'Shipment 1 of 2') };
      const res = parseExtraVendorEmail(shipped, [splitConf]);
      expect(res.parsed.items).toEqual([
        { title: 'Antapex WSG Insecticide - CASE (4 x 200g Jars)', quantity: null },
      ]);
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
    const matchingConf = {
      id: 'gmp-conf-1',
      from_address: 'customerservice@gemplers.com',
      subject: 'Order #SO5096093 confirmed',
      body_text: '',
      body_html: '<div>Order summary</div><div>Universal Pesticide Application Signs 4 x 5 in &times; 26</div><div>Item # 127544.</div><div>Subtotal $348.14</div>',
    };

    test('pairs exact matching order number and preserves dimensions in title', () => {
      expect(isExtraVendorReceiptEmail(shipped)).toBe(true);
      const res = parseExtraVendorEmail(shipped, [matchingConf]);
      expect(res.spec.vendor).toBe('gemplers');
      expect(res.parsed).toEqual({
        orderNumber: 'SO5096093',
        shipmentId: 'SO5096093',
        shipmentKey: 'SO5096093',
        items: [{ title: 'Universal Pesticide Application Signs 4 x 5 in', quantity: 26 }],
      });
    });

    test('holds as empty items when only an unrelated confirmation exists or shipment is partial', () => {
      const unrelated = { ...matchingConf, id: 'gmp-conf-2', subject: 'Order #666365 confirmed' };
      expect(parseExtraVendorEmail(shipped, [unrelated]).parsed.items).toEqual([]);
      const partial = { ...shipped, body_html: '<p>Partial shipment for Sales Order #SO5096093 shipped.</p>' };
      expect(parseExtraVendorEmail(partial, [matchingConf]).parsed.items).toEqual([]);
    });
  });

  describe('Home Depot', () => {
    const delivered = {
      id: 'hd-del-1',
      from_address: 'homedepot@order.homedepot.com',
      subject: 'Order # WH41048304 Delivered: Let us know how we did!',
      body_text: '',
      body_html: '<p>Order # WH41048304 Your package was delivered today. <a href="https://ups.com/track?trackNums=1Z0888D40301953767">Track Delivery</a></p>',
    };
    const shipped = {
      id: 'hd-ship-1',
      from_address: 'homedepot@order.homedepot.com',
      subject: 'Order # WH41048304 Shipped: Your order is on its way, Adam!',
      body_text: '',
      body_html: '<p>Delivery by: UPS Tracking #: 1Z0888D40301953767 PULMIC 16.4 ft. Telescopic Sprayer Wand SKU #1016068737 Internet #342699520 Qty: 1 $179.99</p>',
    };

    test('pairs Delivered email with matching-tracking Shipped email including two priced items', () => {
      expect(isExtraVendorReceiptEmail(delivered)).toBe(true);
      expect(isExtraVendorReceiptEmail(shipped)).toBe(false);
      const twoItemShipped = {
        ...shipped,
        body_html: '<p>Delivery by: UPS Tracking #: 1Z0888D40301953767 PULMIC 16.4 ft. Telescopic Sprayer Wand SKU #1016068737 Internet #342699520 Qty: 1 $179.99 Heavy Duty Hose Nozzle SKU #100222333 Qty: 2 $24.50</p>',
      };
      const res = parseExtraVendorEmail(delivered, [twoItemShipped]);
      expect(res.spec.vendor).toBe('homedepot');
      expect(res.parsed).toEqual({
        orderNumber: 'WH41048304',
        shipmentId: '1Z0888D40301953767',
        shipmentKey: '1Z0888D40301953767',
        items: [
          { title: 'PULMIC 16.4 ft. Telescopic Sprayer Wand', quantity: 1 },
          { title: 'Heavy Duty Hose Nozzle', quantity: 2 },
        ],
      });
    });

    test('holds delivery under its own email key when tracking is missing or does not match shipped notice', () => {
      const noTracking = { ...delivered, body_html: '<p>Order # WH41048304 Your package was delivered today.</p>' };
      expect(parseExtraVendorEmail(noTracking, [shipped]).parsed).toMatchObject({ items: [], shipmentKey: 'hd-del-1' });
      const otherPkg = { ...delivered, id: 'hd-del-2', body_html: '<p>Tracking #: 1Z9999999999999999</p>' };
      expect(parseExtraVendorEmail(otherPkg, [shipped]).parsed).toMatchObject({ items: [], shipmentKey: 'hd-del-2' });
    });
  });

  // Shape of the real store-delivery email of 2026-12-18; every name and number here is made up.
  describe('Home Depot store delivery', () => {
    const block = (lines) => `<tr><td><img src="x" /></td><td>${lines.map((l) => `<p>${l}</p>`).join('')}</td></tr>&nbsp`;
    const MIXER = ['5 Gal. Test Mixer', 'SKU #1000000001', 'Internet #300000001', 'Qty: 1'];
    const CAN = ['Sample Brand', 'TESTCO 34 Gal. Can with Lid', 'SKU #1000000002', 'Internet #300000002', 'Qty: 2'];
    const body = (...groups) => `<p>We delivered your order.</p><p>Order # WH00000001</p><p>Order Details</p><p>Deliver to Test Person:</p><p>Delivery</p>${groups.join('')}<img src="y"><p>YOU MIGHT ALSO LIKE</p><img src="z"><p>Something Else</p>`;
    const group = (status, ...items) => `<p>${status}</p><p>Fri, Dec 18</p><p>Delivery Vehicle:</p><p>Car</p>${items.map(block).join('')}`;
    const delivery = {
      id: 'hds-1', gmail_id: 'gm-hds-1', from_address: 'HomeDepotPro@order.homedepot.com', subject: 'We delivered your order.',
      received_at: '2026-12-18T17:00:00Z', body_text: '', body_html: body(group('Delivered', CAN, MIXER)),
    };

    test('reads the order number and items from the delivery email itself', () => {
      expect(isExtraVendorReceiptEmail(delivery)).toBe(true);
      const { spec, parsed } = parseExtraVendorEmail(delivery, [delivery]);
      expect(spec.vendor).toBe('homedepot');
      expect(parsed).toEqual({
        orderNumber: 'WH00000001', shipmentId: null, shipmentKey: 'gm-hds-1',
        items: [{ title: 'Sample Brand TESTCO 34 Gal. Can with Lid', quantity: 2 }, { title: '5 Gal. Test Mixer', quantity: 1 }],
      });
    });

    test('the order confirmation is never a trigger', () => {
      expect(isExtraVendorReceiptEmail({ ...delivery, subject: 'We received your delivery order!' })).toBe(false);
      expect(isExtraVendorReceiptEmail({ ...delivery, from_address: 'homedepotpro@evil.example' })).toBe(false);
    });

    test('a second delivery on the order keeps its own key and goes to a person', () => {
      const second = { ...delivery, id: 'hds-2', gmail_id: 'gm-hds-2', received_at: '2026-12-20T17:00:00Z' };
      expect(parseExtraVendorEmail(second, [second, delivery]).parsed).toMatchObject({ shipmentKey: 'gm-hds-2', items: [] });
      // The first one still reads the same once the second has arrived, and another order never holds it.
      expect(parseExtraVendorEmail(delivery, [second, delivery]).parsed.items).toHaveLength(2);
      const other = { ...delivery, id: 'hds-0', body_html: delivery.body_html.replace('WH00000001', 'WH00000009') };
      expect(parseExtraVendorEmail(second, [other]).parsed.items).toHaveLength(2);
      const packageForm = { ...delivery, id: 'hds-3', subject: 'Order # WH00000001 Delivered: Let us know how we did!' };
      expect(parseExtraVendorEmail(second, [packageForm]).parsed.items).toEqual([]);
    });

    test.each([
      ['another group after the delivered one', body(group('Delivered', CAN) + group('Arriving', MIXER))],
      ['two delivered groups', body(group('Delivered', CAN) + group('Delivered', MIXER))],
      ['no delivered group', body(group('Arriving', CAN))],
      ['an item with no readable quantity', body(group('Delivered', CAN, MIXER.slice(0, 3)))],
      ['no items', body(group('Delivered'))],
    ])('%s is never read into items', (_name, html) => {
      expect(parseExtraVendorEmail({ ...delivery, body_html: html }).parsed).toMatchObject({ items: [], shipmentKey: 'gm-hds-1' });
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

    test('parses ParcelDelivery JSON-LD and holds quantity as null when JSON-LD omits pack quantity', () => {
      expect(isExtraVendorReceiptEmail(arrived)).toBe(true);
      const res = parseExtraVendorEmail(arrived);
      expect(res.spec.vendor).toBe('stickermule');
      expect(res.parsed).toEqual({
        orderNumber: 'R625853227',
        shipmentId: '1Z800E890329916350',
        shipmentKey: '1Z800E890329916350',
        items: [{ title: 'Custom 4" x 5" Rounded corner stickers pack of 500', quantity: null }],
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

  describe('Sprayer Depot', () => {
    const upsShipped = {
      id: 'sd-ship-1',
      gmail_id: 'gmail-sd-1',
      from_address: 'sales@sprayerdepot.com',
      subject: 'Your Order #SO754890 Has Shipped!',
      body_text: '',
      body_html: [
        '<BODY>Dear Adam&nbsp;Benetti,<br />Good news! Your order has shipped.<br />',
        '<span><a href="http://wwwapps.ups.com/WebTracking/track?track=yes&trackNums=1Z0JH9100319923705"> Check Your Shipping Status! Your Order Number: SO754890 </span><br />',
        'Delivery Method: UPS Ground<br />',
        'Shipment Tracking Number: <a href="http://wwwapps.ups.com/WebTracking/track?track=yes&trackNums=1Z0JH9100319923705">1Z0JH9100319923705</a> &nbsp;',
        '<p>Thanks for shopping at Sprayer Depot.</p></BODY>',
      ].join('\n'),
    };

    test('parses NetSuite UPS and FedEx shipment notices with itemless placeholder', () => {
      expect(isExtraVendorReceiptEmail(upsShipped)).toBe(true);
      const res = parseExtraVendorEmail(upsShipped);
      expect(res.spec.vendor).toBe('sprayerdepot');
      expect(res.parsed).toEqual({
        orderNumber: 'SO754890',
        shipmentId: '1Z0JH9100319923705',
        shipmentKey: '1Z0JH9100319923705',
        items: [],
      });

      const fedexShipped = {
        ...upsShipped,
        id: 'sd-ship-2',
        gmail_id: 'gmail-sd-2',
        subject: 'Your Order #SO722069 Has Shipped!',
        body_html: '<BODY>Your Order Number: SO722069<br />Delivery Method: FedEx<br />Shipment Tracking Number: <a href="https://www.fedex.com/fedextrack/?tracknumbers=380536080567">380536080567</a> &nbsp;<p>Thanks for shopping.</p></BODY>',
      };
      expect(parseExtraVendorEmail(fedexShipped).parsed).toEqual({
        orderNumber: 'SO722069',
        shipmentId: '380536080567',
        shipmentKey: '380536080567',
        items: [],
      });
    });

    test('handles multi-box <BR>-separated tracking numbers inside href cleanly', () => {
      const multiBox = {
        ...upsShipped,
        id: 'sd-ship-3',
        gmail_id: 'gmail-sd-3',
        subject: 'Your Order #SO707438 Has Shipped!',
        body_html: '<BODY>Your Order Number: SO707438<br />Delivery Method: UPS Ground<br />Shipment Tracking Number: <a href="http://wwwapps.ups.com/WebTracking/track?track=yes&trackNums=1Z182W840392708218<BR>1Z182W840392669225" >1Z182W840392708218<BR>1Z182W840392669225</a> &nbsp;<p>Thanks for shopping.</p></BODY>',
      };
      expect(parseExtraVendorEmail(multiBox).parsed).toEqual({
        orderNumber: 'SO707438',
        shipmentId: '1Z182W840392708218',
        shipmentKey: '1Z182W840392708218',
        items: [],
      });
    });

    test('falls back to email id (never N/A, next line, or orderNumber) when tracking is missing', () => {
      const blankTracking = {
        ...upsShipped,
        id: 'sd-ship-4',
        gmail_id: 'gmail-sd-4',
        subject: 'Your Order #SO709647 Has Shipped!',
        body_html: '<BODY>Your Order Number: SO709647<br />Delivery Method: <br />Shipment Tracking Number:  &nbsp;\n<p>Thanks for shopping at Sprayer Depot.</p></BODY>',
      };
      expect(parseExtraVendorEmail(blankTracking).parsed).toEqual({
        orderNumber: 'SO709647',
        shipmentId: null,
        shipmentKey: 'gmail-sd-4',
        items: [],
      });

      const pickupNa = {
        ...upsShipped,
        id: 'sd-ship-5',
        gmail_id: 'gmail-sd-5',
        subject: 'Your Order #SO709640 Has Shipped!',
        body_html: '<BODY>Your Order Number: SO709640<br />Delivery Method: Please Pick Up Your Order<br />Shipment Tracking Number: N/A &nbsp;<p>Thanks for shopping.</p></BODY>',
      };
      expect(parseExtraVendorEmail(pickupNa).parsed).toEqual({
        orderNumber: 'SO709640',
        shipmentId: null,
        shipmentKey: 'gmail-sd-5',
        items: [],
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
    expect(isExtraVendorReceiptEmail({
      from_address: 'sales@sprayerdepot.com',
      subject: 'How We Ship Fast and Save You from Downtime',
    })).toBe(false);
    expect(isExtraVendorReceiptEmail({
      from_address: 'sales@sprayerdepot.com',
      subject: 'Cyber Monday is Live!',
    })).toBe(false);
  });
});
