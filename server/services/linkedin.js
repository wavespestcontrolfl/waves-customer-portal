/**
 * LinkedIn (Community Management API) service — single owned company page.
 *
 * Mirrors the Google Business Profile OAuth pattern (server/services/google-business.js)
 * but for ONE organization (Waves' own page), and with hand-rolled OAuth + REST
 * (LinkedIn has no Node SDK we use): authorization-code exchange, token refresh,
 * tokens persisted in `system_settings` (key `linkedin.oauth_tokens`), and a
 * Posts-API publish path used by social-media.js postToLinkedIn.
 *
 * ── VERIFY AGAINST CURRENT LINKEDIN DOCS before go-live (these churn, and were
 *    not web-verifiable when written; all are env-overridable) ───────────────
 *   - LINKEDIN_API_VERSION (the `LinkedIn-Version: YYYYMM` header the Posts API
 *     requires) — set to a CURRENT month LinkedIn supports.
 *   - LINKEDIN_SCOPES — company-page posting needs `w_organization_social`
 *     (+ `r_organization_social` to read/verify). NOT `w_member_social` (that's
 *     personal-profile posting).
 *   - Posts API body shape (`/rest/posts`) — `author`, `commentary`, `visibility`,
 *     `distribution`, `lifecycleState`. Pictures go through the Images API
 *     (initializeUpload → urn:li:image): the article thumbnail on a link post,
 *     or `content.media` on a post with no link.
 *   - Refresh tokens are only issued to LinkedIn-approved apps. If none is
 *     returned, access tokens last ~60 days and the admin must re-authorize.
 *
 * Env: LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, LINKEDIN_COMPANY_ID (org URN
 *      numeric id), LINKEDIN_REDIRECT_URI (defaults to the portal callback).
 */

const logger = require('./logger');
const db = require('../models/db');
const { publicPortalUrl } = require('../utils/portal-url');
const { isTrustedWavesUrl, resolveTrustedWavesUrl } = require('../utils/trusted-waves-url');
const { linkedinArticleCard } = require('./linkedin-article');

const TOKEN_KEY = 'linkedin.oauth_tokens';
const AUTH_BASE = 'https://www.linkedin.com/oauth/v2/authorization';
const TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';
const POSTS_URL = 'https://api.linkedin.com/rest/posts';
const IMAGES_URL = 'https://api.linkedin.com/rest/images';
const VIDEOS_URL = 'https://api.linkedin.com/rest/videos';
const ORG_ACLS_URL = 'https://api.linkedin.com/rest/organizationAcls';
// Article thumbnails are our own CDN-rehosted heroes (~100-300 KB); anything
// bigger is a misconfiguration, not a legitimate thumbnail.
const MAX_THUMBNAIL_BYTES = 10 * 1024 * 1024;

// LinkedIn-API specifics — confirmed against Microsoft Learn Posts API docs
// (defaultMoniker li-lms-2026-06) on 2026-06. LinkedIn sunsets monthly versions,
// so bump LINKEDIN_API_VERSION when the current one is deprecated. Scopes per the
// docs' Permissions table: w_organization_social (post) + r_organization_social
// (read/verify); both require an ADMINISTRATOR/CONTENT_ADMIN page role.
// NOTE: verifyOrgAccess() hits /organizationAcls, which needs an org-admin READ
// scope (e.g. rw_organization_admin) that we deliberately DON'T request by default
// — it broadens the consent screen and many apps aren't approved for it. Without
// it the ACL call 403s and _recordOrgVerification() records null (verification
// skipped, never a false "unverified"). To enable the company-admin check, add the
// admin scope to LINKEDIN_SCOPES once the LinkedIn app is approved for it.
const API_VERSION = process.env.LINKEDIN_API_VERSION || '202606';
// r_organization_social_feed: read engagement (likes/comments) on the page's
// own posts via /rest/socialActions — the social engagement ingest. Owner
// decision 2026-08-27. A token authorized BEFORE this scope was added lacks
// it; linkedinEngagementReady() reports that and the ingest skips LinkedIn
// until the page is re-authorized. If LinkedIn rejects the authorize URL
// (app not approved for the scope), set LINKEDIN_SCOPES to the prior pair.
const ENGAGEMENT_SCOPE = 'r_organization_social_feed';
const SCOPES = (process.env.LINKEDIN_SCOPES || `w_organization_social r_organization_social ${ENGAGEMENT_SCOPE}`)
  .split(/[\s,]+/).filter(Boolean);
// Two minutes for LinkedIn to process a video.
const VIDEO_LOOKS = 24;
const VIDEO_LOOK_EVERY_MS = 5000;
const ACCESS_TOKEN_SKEW_MS = 5 * 60 * 1000; // refresh a bit before actual expiry

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

class LinkedInService {
  constructor() {
    this.clientId = process.env.LINKEDIN_CLIENT_ID || null;
    this.clientSecret = process.env.LINKEDIN_CLIENT_SECRET || null;
    this.companyId = process.env.LINKEDIN_COMPANY_ID || null; // org URN numeric id
    this.configured = !!(this.clientId && this.clientSecret);

    // LinkedIn requires an EXACT redirect_uri match against the app registration,
    // which uses the canonical portal host. Derive it from publicPortalUrl()
    // (PUBLIC_PORTAL_URL / PORTAL_URL / CLIENT_URL / PORTAL_DOMAIN → portal default),
    // NOT RAILWAY_PUBLIC_DOMAIN — that resolves to the generated *.up.railway.app
    // host and would break the exact-match. Override with LINKEDIN_REDIRECT_URI.
    this.redirectUri =
      process.env.LINKEDIN_REDIRECT_URI ||
      `${publicPortalUrl()}/api/admin/settings/linkedin/callback`;

    if (!this.configured) {
      logger.warn('[linkedin] No LINKEDIN_CLIENT_ID/SECRET — LinkedIn integration disabled');
    }
  }

  // ── OAuth: authorization URL ──────────────────────────────────────────────
  getAuthUrl(state) {
    if (!this.clientId) throw new Error('LINKEDIN_CLIENT_ID not configured');
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      state: String(state || ''),
      scope: SCOPES.join(' '),
    });
    return `${AUTH_BASE}?${params.toString()}`;
  }

  // ── Token storage (system_settings, mirrors GBP storeTokens) ──────────────
  async _getStoredTokens() {
    try {
      const row = await db('system_settings').where({ key: TOKEN_KEY }).first();
      return parseJsonObject(row?.value);
    } catch (err) {
      logger.warn(`[linkedin] Stored token lookup failed: ${err.message}`);
      return {};
    }
  }

  async storeTokens(tokens = {}, options = {}) {
    const existing = options.merge ? await this._getStoredTokens() : {};
    const accessToken = tokens.access_token || existing.access_token || null;
    if (!accessToken) {
      throw new Error('LinkedIn did not return an access token. Re-run authorization.');
    }
    const now = Date.now();
    const record = {
      access_token: accessToken,
      refresh_token: tokens.refresh_token || existing.refresh_token || null,
      token_expires_at: tokens.expires_in
        ? new Date(now + Number(tokens.expires_in) * 1000).toISOString()
        : existing.token_expires_at || null,
      refresh_token_expires_at: tokens.refresh_token_expires_in
        ? new Date(now + Number(tokens.refresh_token_expires_in) * 1000).toISOString()
        : existing.refresh_token_expires_at || null,
      scope: tokens.scope || existing.scope || SCOPES.join(' '),
      // Carry the org-verification result across a refresh (merge:true) so a known
      // page-admin mismatch isn't silently reset to null (which the publish path
      // treats as non-blocking). A fresh grant (merge:false) has existing={} → null,
      // and _recordOrgVerification re-computes it.
      org_verified: typeof existing.org_verified === 'boolean' ? existing.org_verified : null,
      updated_at: new Date().toISOString(),
    };

    const ts = new Date();
    await db('system_settings')
      .insert({
        key: TOKEN_KEY,
        value: JSON.stringify(record),
        category: 'integrations',
        description: 'LinkedIn OAuth tokens for the company page',
        created_at: ts,
        updated_at: ts,
      })
      .onConflict('key')
      .merge({
        value: JSON.stringify(record),
        category: 'integrations',
        description: 'LinkedIn OAuth tokens for the company page',
        updated_at: ts,
      });

    this.configured = true;
    return {
      connected: true,
      tokenExpiresAt: record.token_expires_at,
      hasRefreshToken: !!record.refresh_token,
    };
  }

  // ── OAuth: authorization-code → tokens ────────────────────────────────────
  async handleCallback(code) {
    if (!code) throw new Error('Missing authorization code');
    if (!this.clientId || !this.clientSecret) throw new Error('LinkedIn client credentials not configured');
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: this.redirectUri,
    });
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) {
      throw new Error(`LinkedIn token exchange ${res.status}: ${(await res.text()).slice(0, 500)}`);
    }
    const tokens = await res.json();
    // Fresh authorization-code grant: REPLACE, don't merge. If LinkedIn omits a
    // refresh_token (common for non-approved apps), merging would retain the prior
    // grant's refresh token + expiry — leaving health/UI reporting a refreshable
    // connection that actually belongs to an old grant, and _getValidAccessToken()
    // would later refresh with stale creds instead of prompting re-auth. (merge:true
    // is correct only for the refresh-token exchange path in _getValidAccessToken.)
    const result = await this.storeTokens(tokens, { merge: false });
    // Soft-verify the authorizing account actually administers LINKEDIN_COMPANY_ID.
    // Never block the connection on it (the org-ACL response shape isn't doc-verified
    // here, and a transient failure shouldn't strand a valid token) — record the
    // outcome so getStatus / the UI can warn instead of silently 403-ing at post time.
    await this._recordOrgVerification();
    return result;
  }

  // Best-effort: confirm the connected account admins the configured company id.
  // Persists `org_verified` (true/false/null) into the stored token record and
  // logs a warning on a mismatch. Returns the boolean (or null when unknown).
  async _recordOrgVerification() {
    if (!this.companyId) return null;
    try {
      const { adminedOrganizations } = await this.verifyOrgAccess();
      // Compare the numeric org id for EQUALITY — a substring match would mark
      // company 123 verified against urn:li:organization:1123 (a different org).
      const target = String(this.companyId).trim();
      const orgId = (o) => String(o).trim().replace(/^urn:li:organization:/, '');
      const verified = (adminedOrganizations || []).some((o) => orgId(o) === target);
      const existing = await this._getStoredTokens();
      await db('system_settings')
        .where({ key: TOKEN_KEY })
        .update({ value: JSON.stringify({ ...existing, org_verified: verified }), updated_at: new Date() });
      if (!verified) {
        logger.warn(`[linkedin] Authorized account does not administer org ${target} — company-page posts will 403 until reconnected with the right page admin.`);
      }
      return verified;
    } catch (err) {
      logger.warn(`[linkedin] Org verification skipped: ${err.message}`);
      return null;
    }
  }

  // ── Engagement read (socialActions) ───────────────────────────────────────
  // Whether the stored grant can read engagement: connected AND its scope
  // string carries r_organization_social_feed. Tokens minted before that scope
  // joined SCOPES report { ready: false, reason } so the ingest skips LinkedIn
  // with one warning instead of failing every target every sweep.
  async linkedinEngagementReady() {
    if (!this.configured) return { ready: false, reason: 'LinkedIn not configured' };
    const stored = await this._getStoredTokens();
    if (!stored.access_token) return { ready: false, reason: 'LinkedIn not connected' };
    if (!String(stored.scope || '').split(/[\s,]+/).includes(ENGAGEMENT_SCOPE)) {
      return { ready: false, reason: `LinkedIn token lacks ${ENGAGEMENT_SCOPE} — re-authorize the page in Settings → Social` };
    }
    return { ready: true };
  }

  // GET /rest/socialActions/{urn} → { likesSummary, commentsSummary }. Read
  // only; used by the engagement ingest (social-engagement.js).
  async fetchSocialActions(postUrn) {
    const token = await this._getValidAccessToken();
    const res = await fetch(`https://api.linkedin.com/rest/socialActions/${encodeURIComponent(postUrn)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'LinkedIn-Version': API_VERSION,
        'X-Restli-Protocol-Version': '2.0.0',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`LinkedIn socialActions ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }

  // ── Valid access token (refresh when possible) ────────────────────────────
  async _getValidAccessToken() {
    const stored = await this._getStoredTokens();
    if (!stored.access_token) throw new Error('LinkedIn not connected — authorize first.');

    const expMs = stored.token_expires_at ? new Date(stored.token_expires_at).getTime() : 0;
    const stillValid = expMs && expMs - Date.now() > ACCESS_TOKEN_SKEW_MS;
    if (stillValid) return stored.access_token;

    // Try refresh (only works for LinkedIn-approved apps that were issued a
    // refresh token). On any failure, fall back to the stored token — an
    // expired one yields a 401 at post time, surfacing "re-authorize".
    if (stored.refresh_token && this.clientId && this.clientSecret) {
      try {
        const body = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: stored.refresh_token,
          client_id: this.clientId,
          client_secret: this.clientSecret,
        });
        const res = await fetch(TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        });
        if (res.ok) {
          await this.storeTokens(await res.json(), { merge: true });
          return (await this._getStoredTokens()).access_token;
        }
        logger.warn(`[linkedin] token refresh failed ${res.status}: ${(await res.text()).slice(0, 200)}`);
      } catch (err) {
        logger.warn(`[linkedin] token refresh error: ${err.message}`);
      }
    }
    return stored.access_token;
  }

  // ── Actively refresh + validate the grant (for token-health) ──────────────
  // Performs the refresh-token exchange against the known token endpoint and
  // surfaces the result, so a revoked grant (invalid_grant) is caught BEFORE the
  // next publish rather than reported healthy off stored metadata. Returns
  // { ok, error, expiresAt }. ok:false with no refresh token means "re-auth".
  async tryRefresh() {
    const stored = await this._getStoredTokens();
    if (!stored.refresh_token || !this.clientId || !this.clientSecret) {
      return { ok: false, error: 'No refresh token — re-authorize', expiresAt: stored.token_expires_at || null };
    }
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: stored.refresh_token,
        client_id: this.clientId,
        client_secret: this.clientSecret,
      });
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      if (!res.ok) {
        return { ok: false, error: `refresh ${res.status}: ${(await res.text()).slice(0, 200)}`, expiresAt: stored.token_expires_at || null };
      }
      await this.storeTokens(await res.json(), { merge: true });
      const updated = await this._getStoredTokens();
      return { ok: true, error: null, expiresAt: updated.token_expires_at || null };
    } catch (err) {
      return { ok: false, error: err.message, expiresAt: stored.token_expires_at || null };
    }
  }

  // ── Connection status (for the admin Integrations UI) ─────────────────────
  async getStatus() {
    const stored = await this._getStoredTokens();
    return {
      configured: this.configured,
      connected: !!stored.access_token,
      companyId: this.companyId,
      tokenExpiresAt: stored.token_expires_at || null,
      refreshTokenExpiresAt: stored.refresh_token_expires_at || null,
      hasRefreshToken: !!stored.refresh_token,
      scope: stored.scope || null,
      orgVerified: typeof stored.org_verified === 'boolean' ? stored.org_verified : null,
    };
  }

  // ── Confirm the org URN id + admin access (organizationAcls) ──────────────
  // Use this to verify LINKEDIN_COMPANY_ID is the right org and that the
  // authorizing user administers it. Returns the list of admined org URNs.
  async verifyOrgAccess() {
    const token = await this._getValidAccessToken();
    // Don't filter to role=ADMINISTRATOR: a Page Content Admin / sponsored-content
    // poster can publish to the company page too, so a role filter would mark those
    // valid accounts unverified and make the publish path wrongly skip LinkedIn.
    // Fetch all APPROVED roles and let the org-id match decide; the Posts API still
    // enforces the actual posting permission at publish time.
    const url = `${ORG_ACLS_URL}?q=roleAssignee&state=APPROVED`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'LinkedIn-Version': API_VERSION,
        'X-Restli-Protocol-Version': '2.0.0',
      },
    });
    if (!res.ok) throw new Error(`LinkedIn organizationAcls ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    // The org URN can arrive as organizationTarget, organization, or organization~.id
    // depending on the response projection — read all three.
    const orgs = (data.elements || [])
      .map((e) => e.organizationTarget || e.organization || e['organization~']?.id || null)
      .filter(Boolean);
    return { adminedOrganizations: orgs, raw: data.elements || [] };
  }

  // The thumbnail fetch is a server-side request driven by caller-supplied
  // data (admin publish routes accept imageUrl in the request body), so only
  // fetch HTTPS URLs from hosts we control — otherwise a portal user could
  // point the fetch at localhost/private-network/metadata endpoints (SSRF)
  // and have the response uploaded to LinkedIn.
  _isTrustedImageUrl(imageUrl) {
    return isTrustedWavesUrl(imageUrl);
  }

  // ── Images API: rehost a public image as a LinkedIn image URN ─────────────
  // initializeUpload → PUT the binary → poll until AVAILABLE → urn:li:image:….
  // LinkedIn does NOT scrape article URLs, so without this the article card
  // renders with no picture at all. Throws on any failure — the createPost
  // call site treats the thumbnail as best-effort and never lets it block the
  // post.
  // Errors name the failure and status, never the caller-supplied URL: the
  // callers log err.message, and an admin-supplied URL can carry a token.
  async _uploadImageFromUrl(imageUrl, token) {
    const safeImageUrl = resolveTrustedWavesUrl(imageUrl);
    if (!safeImageUrl) {
      throw new Error('untrusted thumbnail URL host');
    }
    const owner = `urn:li:organization:${this.companyId}`;
    const initRes = await fetch(`${IMAGES_URL}?action=initializeUpload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'LinkedIn-Version': API_VERSION,
        'X-Restli-Protocol-Version': '2.0.0',
      },
      body: JSON.stringify({ initializeUploadRequest: { owner } }),
    });
    if (!initRes.ok) {
      throw new Error(`LinkedIn images initializeUpload ${initRes.status}: ${(await initRes.text()).slice(0, 300)}`);
    }
    const { value } = await initRes.json();
    if (!value?.uploadUrl || !value?.image) {
      throw new Error('LinkedIn initializeUpload returned no uploadUrl/image URN');
    }

    // Fetch the hosted image (our CDN-rehosted JPEG hero) with a bounded wait
    // that stays armed THROUGH the body read — a slow drip-fed body would
    // otherwise buffer forever after the header timer cleared. redirect:
    // 'error' closes the redirect hole in the host allowlist (a trusted host
    // 302-ing to a private/metadata address would otherwise be followed);
    // our CDN and hub serve images directly. Size-capped both by declared
    // Content-Length and by the actual bytes read.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let bytes;
    try {
      const imgRes = await fetch(safeImageUrl, { signal: controller.signal, redirect: 'error' });
      if (!imgRes.ok) throw new Error(`thumbnail image fetch ${imgRes.status}`);
      const declared = Number(imgRes.headers?.get?.('content-length') || 0);
      if (declared > MAX_THUMBNAIL_BYTES) {
        throw new Error(`thumbnail too large (${declared} bytes declared)`);
      }
      // Enforce the byte cap DURING the read — a body that omits or
      // underreports Content-Length must not buffer past the cap before the
      // check fires. Abort the connection the moment the cap is crossed.
      if (imgRes.body?.getReader) {
        const reader = imgRes.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > MAX_THUMBNAIL_BYTES) {
            controller.abort();
            throw new Error(`thumbnail exceeds ${MAX_THUMBNAIL_BYTES} bytes mid-read`);
          }
          chunks.push(Buffer.from(value));
        }
        bytes = Buffer.concat(chunks);
      } else {
        // No readable stream (empty bodies / non-stream responses): buffered
        // read, still capped below.
        bytes = Buffer.from(await imgRes.arrayBuffer());
      }
    } finally {
      clearTimeout(timeout);
    }
    if (!bytes.length) throw new Error('thumbnail image fetch returned empty body');
    if (bytes.length > MAX_THUMBNAIL_BYTES) {
      throw new Error(`thumbnail too large (${bytes.length} bytes)`);
    }

    // ALWAYS re-encode to a clean JPEG before the PUT, for two reasons:
    // (1) LinkedIn's Images API accepts JPG/PNG/GIF only, and the admin
    // BlogPage share passes the published .webp hero URL straight through —
    // unconverted bytes get rejected and the post silently ships without its
    // thumbnail. (2) Even accepted formats must not PUT the fetched bytes
    // unchanged: the re-encode drops every metadata block (EXIF, XMP, and
    // C2PA/AI-provenance segments), matching the uploadImageToS3 hygiene the
    // other platforms get, and .rotate() bakes EXIF orientation into pixels
    // first so nothing publishes sideways. A conversion failure throws —
    // createPost then posts without the thumbnail.
    {
      const sharp = require('sharp');
      bytes = await sharp(bytes).rotate().jpeg({ quality: 85 }).toBuffer();
    }

    const putRes = await fetch(value.uploadUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    if (!putRes.ok) {
      throw new Error(`LinkedIn image upload ${putRes.status}: ${(await putRes.text()).slice(0, 300)}`);
    }

    // Ingestion is asynchronous: a post created while the image is still
    // PROCESSING can fail or publish without the thumbnail. Poll (bounded)
    // until AVAILABLE; on FAILED or budget exhaustion, throw — the caller
    // then posts without a thumbnail rather than risking the whole share.
    await this._waitForImageAvailable(value.image, token);
    return value.image;
  }

  async _waitForImageAvailable(imageUrn, token, { attempts = 6, delayMs = 2500 } = {}) {
    let lastStatus = null;
    for (let i = 0; i < attempts; i++) {
      const res = await fetch(`${IMAGES_URL}/${encodeURIComponent(imageUrn)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'LinkedIn-Version': API_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
        },
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        lastStatus = data?.status || null;
        if (lastStatus === 'AVAILABLE') return;
        if (lastStatus && /FAILED/i.test(lastStatus)) {
          throw new Error(`LinkedIn image processing failed: ${lastStatus}`);
        }
      }
      // Non-200 status reads are transient-retryable within the same budget.
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    throw new Error(`LinkedIn image not AVAILABLE after ${attempts} checks (last: ${lastStatus || 'unknown'})`);
  }

  // ── Publish a post to the company page (Posts API) ────────────────────────
  // LinkedIn does NOT scrape article URLs, so we must set title/description on
  // the article ourselves (per the Posts API docs) — and upload the image as
  // the article thumbnail via the Images API, or the share has no picture.
  async createPost({ text, link, title, description, imageUrl } = {}) {
    if (!this.companyId) throw new Error('LINKEDIN_COMPANY_ID not configured');
    const commentary = String(text || '').trim();
    if (!commentary) throw new Error('LinkedIn post requires text');

    const token = await this._getValidAccessToken();
    const body = this._postBody(commentary);
    const article = linkedinArticleCard({ link, title, description });
    if (article) {
      // Best-effort thumbnail: a failed upload logs and posts without a
      // picture rather than dropping the share entirely.
      if (imageUrl) {
        try {
          article.thumbnail = await this._uploadImageFromUrl(imageUrl, token);
        } catch (err) {
          logger.warn(`[linkedin] article thumbnail upload failed (posting without image): ${err.message}`);
        }
      }
      body.content = { article };
    } else if (imageUrl) {
      // No link means no article card, so the picture goes out as a
      // single-image post (content.media). Before this, every link-less post
      // (the studio's daily campaign card) reached LinkedIn as bare text
      // although Google Business got the same picture. Same best-effort rule
      // as the thumbnail: a failed upload posts the text alone.
      try {
        body.content = { media: { id: await this._uploadImageFromUrl(imageUrl, token) } };
      } catch (err) {
        logger.warn(`[linkedin] image upload failed (posting text only): ${err.message}`);
      }
    }

    const postId = await this._publish(body, token);
    // imageUrl is present ONLY when the picture upload succeeded (article
    // thumbnail or single-image media) — a best-effort miss posts without a
    // picture, and consumers (studio legacy-card alert) must not assume the
    // image shipped.
    const pictureShipped = !!(body.content?.article?.thumbnail || body.content?.media?.id);
    return { platform: 'linkedin', postId, success: true, ...(pictureShipped ? { imageUrl } : {}) };
  }

  _postBody(commentary) {
    return {
      author: `urn:li:organization:${this.companyId}`,
      commentary,
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };
  }

  async _publish(body, token) {
    const res = await fetch(POSTS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'LinkedIn-Version': API_VERSION,
        'X-Restli-Protocol-Version': '2.0.0',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`LinkedIn Posts API ${res.status}: ${(await res.text()).slice(0, 500)}`);
    }
    const postId = res.headers.get('x-restli-id') || res.headers.get('x-linkedin-id') || null;
    logger.info(`[linkedin] company post created: ${postId}`);
    return postId;
  }

  // ── Publish a video to the company page (Videos API, then the Posts API) ──
  // Until the post itself is sent LinkedIn shows nothing, so an error before it carries `uploadStarted: false`.
  async createVideoPost({ text, title, buffer }) {
    const token = await this._getValidAccessToken().catch((err) => { throw Object.assign(err, { uploadStarted: false }); });
    const video = await this._uploadVideo(buffer, token).catch((err) => { throw Object.assign(err, { uploadStarted: false }); });
    const postId = await this._publish({ ...this._postBody(text), content: { media: { id: video, title } } }, token);
    return { platform: 'linkedin', postId, success: true, mediaType: 'video' };
  }

  async _videos(path, token, body) {
    const res = await fetch(`${VIDEOS_URL}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'LinkedIn-Version': API_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`LinkedIn Videos API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  }

  // Start, send the parts LinkedIn asks for, finish, and wait until it can be posted.
  async _uploadVideo(buffer, token) {
    const owner = `urn:li:organization:${this.companyId}`;
    const started = await this._videos('?action=initializeUpload', token, {
      initializeUploadRequest: { owner, fileSizeBytes: buffer.length, uploadCaptions: false, uploadThumbnail: false },
    });
    const { value: { video, uploadToken, uploadInstructions } } = await started.json();
    const uploadedPartIds = [];
    for (const { uploadUrl, firstByte, lastByte } of uploadInstructions) {
      const res = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: buffer.subarray(firstByte, lastByte + 1) });
      if (!res.ok) throw new Error(`LinkedIn video part ${res.status}`);
      uploadedPartIds.push(res.headers.get('etag'));
    }
    await this._videos('?action=finalizeUpload', token, { finalizeUploadRequest: { video, uploadToken: uploadToken || '', uploadedPartIds } });
    for (let look = 0; look < VIDEO_LOOKS; look += 1) {
      const { status } = await (await this._videos(`/${encodeURIComponent(video)}`, token)).json();
      if (status === 'AVAILABLE') return video;
      if (status === 'PROCESSING_FAILED') throw new Error('LinkedIn could not process the video');
      await new Promise((resolve) => { setTimeout(resolve, VIDEO_LOOK_EVERY_MS); });
    }
    throw new Error('LinkedIn was still processing the video');
  }
}

module.exports = new LinkedInService();
module.exports.TOKEN_KEY = TOKEN_KEY;
module.exports._test = { parseJsonObject, SCOPES, API_VERSION, ENGAGEMENT_SCOPE };
