/**
 * Chargeback alerts ring by default (owner 2026-12-24, notification-bell-policy.js DEFAULT_ON_CATEGORIES).
 *
 * Until now the `dispute` category was off with no saved row, and one save on the Settings page stored every switch,
 * the off ones too. A stored "off" therefore says nothing about chargebacks, changed nothing while they were silent
 * anyway, and would keep them silent now. Remove it; a switch turned off after this counts.
 */
exports.up = async function up(knex) {
  await knex('notification_preferences').where({ trigger_key: 'category:dispute', bell_enabled: false }).del();
};

// The removed rows held the old default; nothing to restore.
exports.down = async function down() {};
