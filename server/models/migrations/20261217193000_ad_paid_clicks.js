/**
 * ad_paid_clicks — 60-day paid Google Ads click log for repeat-IP fraud review
 * (owner-approved 2026-12-17, "build both, use fable and astra as advisors").
 *
 * Written ONLY by POST /api/public/visit-check while GATE_AD_PAID_CLICKS=true
 * (strict hub Origin, per-IP + global ET-day caps under an advisory lock).
 * Stores GCLID only (never GBRAID/WBRAID, which Google documents as non-unique
 * aggregate identifiers). UNIQUE (gclid, ip) deduplicates same-IP page reloads
 * while preserving cross-IP replays of the same click ID. Daily 3:30 AM ET
 * retention purges rows older than 60 days regardless of gate state.
 */
exports.up = async function up(knex) {
  await knex.raw(`
    CREATE TABLE ad_paid_clicks (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      clicked_at timestamptz NOT NULL DEFAULT now(),
      gclid varchar(200) NOT NULL CHECK (length(gclid) >= 10 AND length(gclid) <= 200),
      ip inet NOT NULL,
      user_agent varchar(160),
      is_webdriver boolean NOT NULL DEFAULT false,
      google_verified boolean NOT NULL DEFAULT false,
      google_campaign_id varchar(64),
      google_device varchar(32),
      CONSTRAINT ad_paid_clicks_gclid_ip_unique UNIQUE (gclid, ip)
    )
  `);
  await knex.raw('CREATE INDEX idx_ad_paid_clicks_clicked_at ON ad_paid_clicks (clicked_at)');
  await knex.raw('CREATE INDEX idx_ad_paid_clicks_ip_clicked_at ON ad_paid_clicks (ip, clicked_at)');
  await knex.raw('CREATE INDEX idx_ad_paid_clicks_unverified ON ad_paid_clicks (clicked_at) WHERE google_verified = false');
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('ad_paid_clicks');
};
