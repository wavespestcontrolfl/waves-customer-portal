'use strict';
/* global localStorage */
const path = require('node:path');
const assert = require('node:assert/strict');

async function assertBookingRefusals(page, ctx) {
  const { baseUrl, json } = ctx;
  // 1. Customers-only gate refuses unauthenticated / non-customer confirm with 403 + quoteUrl.
  const guestConfirm = await json(await page.request.post(`${baseUrl}/api/booking/confirm`, {
    data: {
      slot_date: ctx.fixture.date,
      slot_start: '13:00',
      service_id: 'pest_control',
      service_type: 'Pest Control',
      new_customer: {
        first_name: 'Guest',
        last_name: 'Prospect',
        phone: '9415559999',
        address_line1: '500 Prospect Lane',
        city: 'Sarasota',
        state: 'FL',
        zip: '34236',
      },
    },
  }), 403);
  assert.equal(guestConfirm.customersOnly, true);
  assert.ok(guestConfirm.quoteUrl, 'Customers-only refusal must return quoteUrl');

  // 2. Missing location returns 400, and an authenticated offer lookup for a non-account out-of-area address returns 400.
  await json(await page.request.get(`${baseUrl}/api/booking/availability?service_type=pest_control`), 400);
  await json(await page.request.get(`${baseUrl}/api/booking/availability?address=999+Wrong+Street&city=Miami&state=FL&zip=33101&service_type=pest_control`, {
    headers: { Authorization: `Bearer ${ctx.customerToken}` },
  }), 400);

  // 3. Authenticated confirm for an address not on the account is refused (400).
  await json(await page.request.post(`${baseUrl}/api/booking/confirm`, {
    headers: { Authorization: `Bearer ${ctx.customerToken}` },
    data: {
      slot_date: ctx.fixture.date,
      slot_start: '13:00',
      service_id: 'pest_control',
      service_type: 'Pest Control',
      new_customer: {
        first_name: 'QA',
        last_name: 'Customer',
        phone: ctx.fixture.phone,
        address_line1: '999 Wrong Street',
        city: 'Miami',
        state: 'FL',
        zip: '33101',
      },
    },
  }), 400);
}

async function openServiceBooking(page, baseUrl) {
  // A signed-in customer at a bare /book sees their own visits and is never asked for a service.
  await page.goto(`${baseUrl}/book`);
  await page.getByRole('heading', { name: 'Your visits', exact: true }).waitFor();
  await page.getByRole('heading', { name: /^(Next visits?|No visits scheduled)$/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Find my best times/ }).count(), 0);
  // A link that names a service opens that service on one screen: the saved address, its times and Book.
  const offered = page.waitForResponse((res) => res.url().includes('/api/booking/availability') && res.status() === 200);
  await page.goto(`${baseUrl}/book?service=pest_control`);
  const availability = await (await offered).json();
  await page.getByRole('heading', { name: 'Pest Control', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Change', exact: true }).waitFor();
  return availability;
}

async function pickTime(page, date, startTime) {
  const dayLabel = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const [hour, minute] = startTime.split(':').map(Number);
  const start = `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''}`;
  await page.getByRole('button', { name: dayLabel, exact: true }).click();
  await page.getByRole('button', { name: new RegExp(`^${dayLabel}, Arriving ${start}[ –]`) }).first().click();
}

function pickSharedSlot(primaryAvailability, siblingAvailability) {
  const siblingByDate = new Map((siblingAvailability?.days || []).map((d) => [d.date, d]));
  for (const day of (primaryAvailability?.days || [])) {
    const sibDay = siblingByDate.get(day.date);
    if (!sibDay) continue;
    for (const slot of (day?.slots || [])) {
      const siblingSlot = (sibDay.slots || []).find(
        (s) => s.start_time === slot.start_time && (s.technician_id || null) === (slot.technician_id || null),
      );
      if (siblingSlot?.slot_sig && slot?.slot_sig) {
        return { day, primarySlot: slot, siblingSlot };
      }
    }
  }
  return null;
}

async function cleanupBookedVisits(db, fixture, keepVisitIds) {
  const rows = await db('scheduled_services')
    .whereIn('customer_id', [fixture.customerId, fixture.siblingCustomerId])
    .whereNotIn('id', [...keepVisitIds])
    .select('id');
  const addedIds = rows.map((r) => r.id);
  if (addedIds.length) {
    await db('job_status_history').whereIn('job_id', addedIds).del();
    await db('scheduled_services').whereIn('id', addedIds).del();
  }
  await db('self_booked_appointments').whereIn('customer_id', [fixture.customerId, fixture.siblingCustomerId]).del();
  await db('booking_intents').whereIn('customer_id', [fixture.customerId, fixture.siblingCustomerId]).del();
}

module.exports = {
  name: 'public-book-checkout-and-slot-collision',
  async run(ctx) {
    const { page, db, fixture, baseUrl, json, artifactDir, waitForFonts } = ctx;
    const beforeRows = await db('scheduled_services')
      .whereIn('customer_id', [fixture.customerId, fixture.siblingCustomerId])
      .select('id');
    const keepVisitIds = new Set(beforeRows.map((r) => r.id));

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await assertBookingRefusals(page, ctx);

      await page.goto(`${baseUrl}/login`);
      await page.evaluate(({ token, refreshToken }) => {
        localStorage.clear();
        localStorage.setItem('waves_token', token);
        if (refreshToken) localStorage.setItem('waves_refresh_token', refreshToken);
      }, { token: ctx.customerToken, refreshToken: ctx.customerRefreshToken || '' });

      const availData = await openServiceBooking(page, baseUrl);
      const siblingAvail = await json(await page.request.get(`${baseUrl}/api/booking/availability?address=200+Example+Court&city=Parrish&state=FL&zip=34219&service_type=pest_control`, {
        headers: { Authorization: `Bearer ${ctx.customerToken}` },
      }));
      const paired = pickSharedSlot(availData, siblingAvail);
      assert.ok(paired, 'Expected primary and sibling properties to share at least one offered slot with distinct signatures');

      await pickTime(page, paired.day.date, paired.primarySlot.start_time);
      const confirmBtn = page.getByRole('button', { name: /^Book / });
      const confirmPromise = page.waitForResponse((res) => res.url().endsWith('/api/booking/confirm'));
      await confirmBtn.click();
      const confirmed = await json(await confirmPromise, 200);
      assert.match(confirmed.confirmationCode || '', /^WPC-/);

      await page.getByRole('heading', { name: 'You\u2019re booked', exact: true }).waitFor();
      await waitForFonts(page);
      await page.screenshot({ path: path.join(artifactDir, 'public-book-confirmed-mobile.png'), fullPage: false });

      const bookingRow = await db('self_booked_appointments')
        .where({ customer_id: fixture.customerId, confirmation_code: confirmed.confirmationCode })
        .first('id', 'date', 'start_time');
      assert.ok(bookingRow, 'Booked visit must persist in self_booked_appointments');
      const bookedRow = await db('scheduled_services')
        .where({ customer_id: fixture.customerId, self_booking_id: bookingRow.id })
        .first('id', 'scheduled_date', 'window_start');
      assert.ok(bookedRow, 'Booked visit must persist in scheduled_services linked by self_booking_id');

      // Competing confirm for the exact same slot using the sibling property's own signed offer must collide (409).
      const collision = await json(await page.request.post(`${baseUrl}/api/booking/confirm`, {
        headers: { Authorization: `Bearer ${ctx.customerToken}` },
        data: {
          slot_date: paired.day.date,
          slot_start: paired.siblingSlot.start_time,
          slot_end: paired.siblingSlot.end_time,
          technician_id: paired.siblingSlot.technician_id || null,
          slot_sig: paired.siblingSlot.slot_sig,
          service_id: 'pest_control',
          service_type: 'Pest Control',
          new_customer: {
            first_name: 'QA',
            last_name: 'Sibling',
            phone: fixture.phone,
            address_line1: '200 Example Court',
            city: 'Parrish',
            state: 'FL',
            zip: '34219',
          },
        },
      }), 409);
      assert.equal(collision.code, 'SLOT_TAKEN');

      const siblingBooked = await db('scheduled_services')
        .where({ customer_id: fixture.siblingCustomerId })
        .whereNotIn('id', [...keepVisitIds]);
      assert.equal(siblingBooked.length, 0, 'Colliding confirm must not insert a duplicate visit');

      return {
        confirmationCode: confirmed.confirmationCode,
        bookedDate: paired.day.date,
        bookedStart: paired.primarySlot.start_time,
        collisionCode: collision.code,
      };
    } finally {
      await cleanupBookedVisits(db, fixture, keepVisitIds);
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
  },
};
