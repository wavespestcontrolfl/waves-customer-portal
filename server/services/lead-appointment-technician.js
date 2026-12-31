'use strict';

/**
 * The technician and the driving for a lead's Add appointment form (owner 2026-12-26). The same answer as the
 * Intelligence Bar's booking card (scheduling/booking-drive-check.js). A lead has no map point of its own, so its
 * place is the customer it already books for, else the saved property lookup of its address. No lookup is started
 * and no map is paid for: an address nobody looked up yet simply has no drive number.
 */
const db = require('../models/db');
const { checkBookingDrive } = require('./scheduling/booking-drive-check');
const { addressKey } = require('./property-lookup/lookup-cache');
const { leadAddressFields, formatAddress } = require('../utils/address-normalizer');
const { deriveWindowEnd } = require('../utils/datetime-et');

async function placeOfLead(lead) {
  const home = lead.customer_id && await db('customers').where({ id: lead.customer_id }).first('latitude', 'longitude', 'zip');
  if (home?.latitude != null) return { lat: home.latitude, lng: home.longitude, zip: home.zip };
  const fields = leadAddressFields(lead);
  const hashes = [...new Set([formatAddress(fields), lead.address].filter(Boolean).map((address) => addressKey(address).hash))];
  const saved = hashes.length && await db('property_lookups').whereIn('address_hash', hashes).whereNotNull('lat').first('lat', 'lng');
  return { lat: saved?.lat, lng: saved?.lng, zip: fields.zip };
}

/** checkBookingDrive's answer for one lead's appointment. Nobody is picked unless `auto` was chosen. */
async function leadAppointmentCheck(lead, { date, time, serviceType, service, durationMinutes, technicianId, auto }) {
  return checkBookingDrive(async () => ({
    technicianId: technicianId || null, pick: auto === true,
    date, windowStart: time, windowEnd: deriveWindowEnd(time, durationMinutes), durationMinutes,
    serviceId: service?.id || null, serviceKey: service?.service_key || null, serviceType,
    customerId: lead.customer_id || null, ...(await placeOfLead(lead)),
  }));
}

/** Who the saved appointment goes to: the named technician, the pick when the form says Auto, else nobody. */
async function leadTechnician(lead, { technicianId, assignmentMode }, booking) {
  if (technicianId || assignmentMode !== 'auto') return { technicianId };
  const { technician } = await leadAppointmentCheck(lead, { ...booking, auto: true });
  return { technicianId: technician?.id, pickedTechnician: technician?.name };
}

module.exports = { leadAppointmentCheck, leadTechnician };
