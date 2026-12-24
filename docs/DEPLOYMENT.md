# Deployment Guide — Waves Customer Portal

## Recommended: Railway (Simplest Full-Stack Deploy)

Railway handles Node.js + PostgreSQL with minimal configuration.

## Current Production Runbook

Production is deployed by Railway from the GitHub `main` branch for
`wavespestcontrolfl/waves-customer-portal`.

- Railway project: `waves-pest-control`
- Railway environment: `production`
- Railway service: `waves-customer-portal`
- Custom domain: `https://portal.wavespestcontrol.com`
- Health check: `https://portal.wavespestcontrol.com/api/health`
- Settings source: Railway service settings (no config file; Railway stops
  reading `railway.toml` on 2026-12-01). Change them in the dashboard or with
  a `railway config plan` / `apply` that declares every variable as
  `preserve()` — a file that leaves a variable out deletes it.
- Builder: Dockerfile `deploy/portal.Dockerfile`, selected by the service's
  Dockerfile path setting. Before 2026-11-02 the portal built with Nixpacks,
  which writes every variable name on one build-file line; at 65,535
  characters every build failed. The build now sees only the ARGs the file
  declares (the `VITE_` names and two Railway markers);
  `server/tests/portal-dockerfile.test.js` fails when client code reads a
  `VITE_` name the file lacks. The app still gets every variable at runtime.
  Rollback: clear the Dockerfile path; the next deploy builds with Nixpacks
  (`nixpacks.toml` adds ffmpeg).
- seo-pipeline-worker is OFF since 2026-12-23 (no job since May 24): source
  disconnected, no deployment. To turn it on, connect this repo's `main` to it
  again. While it is off and the portal has `SEO_PIPELINE_QUEUE_ONLY=true`, a
  full SEO pipeline run stays queued.
- seo-pipeline-worker builder: Dockerfile `deploy/seo-worker.Dockerfile`,
  selected by the service variable
  `RAILWAY_DOCKERFILE_PATH=deploy/seo-worker.Dockerfile` on that service only.
  It has the same Node 26 base and Node floor check as the portal, plus
  ffmpeg. It drops the Nixpacks build step (`npm run build`, the client
  bundle, which the worker never serves). As under Nixpacks, it has no
  browser. Its CMD is the worker script. Nixpacks pinned the worker to Node
  24.10.0, older than the 24.22.1 security floor. Start command:
  `node server/scripts/run-seo-pipeline-worker.js`. Rollback: delete the
  variable; the next deploy builds with Nixpacks.
- Build steps (in the Dockerfile): `npm ci --include=dev`, then
  `npm run build && npx playwright install --with-deps chromium`, then a
  smoke check that runs ffmpeg and prints a PDF from Chromium
- Pre-deploy command: `npm run db:migrate`
- Start command: `node server/index.js`

### Confirm a Production Deploy

Use these checks after a merge to `main`:

```bash
gh api repos/wavespestcontrolfl/waves-customer-portal/commits/main \
  --jq '{sha:.sha,date:.commit.committer.date,message:.commit.message}'

railway deployment list --environment production --service waves-customer-portal --json --limit 5

railway service status --environment production --service waves-customer-portal --json

curl -sS -D - https://portal.wavespestcontrol.com/api/health
```

The active Railway deployment should have:

- `status: SUCCESS`
- `stopped: false`
- `meta.branch: main`
- `meta.commitHash` matching the intended GitHub `main` commit or a later
  commit that contains it
- `meta.configFile: null`
- `meta.serviceManifest.deploy.preDeployCommand: ["npm run db:migrate"]`
- `meta.serviceManifest.deploy.healthcheckPath: /api/health`

### Roll Back Production

Avoid `railway up` for normal production releases. It creates a deployment
from the local checkout/archive instead of the GitHub `main` integration.
For routine changes, merge to `main`. The portal deploys the `live` branch, and
`.github/workflows/release-live.yml` moves `live` forward once an hour (about
:21), so a merge is not live yet: merges share one restart (2026-12-23). It goes
to the newest commit whose full `tests` run on `main` passed (2026-12-24). While
`main` is red or its tests are still queued, nothing new goes live.
Check `meta.commitHash` of the running deployment before you say it is live.

Urgent fix, right away:
`gh workflow run release-live.yml -f urgent=true`. It releases the tip of `main`
without waiting for its tests, and skips the quiet windows (3:50-4:20 AM ET
daily, 6:40-7:15 AM ET Mondays).

To go back to a deploy on every merge, set the portal service's branch in
Railway to `main`.

Do not use `railway down` as rollback. It removes the latest deployment from
the service and can take the app offline if no older active deployment remains.

Preferred rollback path:

1. Open Railway dashboard -> `waves-pest-control` -> `production` ->
   `waves-customer-portal` -> Deployments.
2. Find the most recent known-good deployment from `main`.
3. Confirm it is for the expected commit and has `status: SUCCESS`.
4. Use Railway's Rollback action for that deployment.
5. Re-run the production deploy checks above.

Emergency API rollback path:

```bash
# Requires a Railway token with access to the production project.
export RAILWAY_TOKEN=<token>
export RAILWAY_DEPLOYMENT_ID=<known-good-deployment-id>

curl -sS https://backboard.railway.com/graphql/v2 \
  -H "Authorization: Bearer ${RAILWAY_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"query":"mutation($id:String!){ deploymentRollback(id:$id) }","variables":{"id":"'"${RAILWAY_DEPLOYMENT_ID}"'"}}'
```

After rollback, wait for `railway service status` to report `SUCCESS` and
`stopped: false`, then verify both:

```bash
curl -sS -D - https://portal.wavespestcontrol.com/api/health
curl -sS -D - https://waves-customer-portal-production.up.railway.app/api/health
```

### Staging Status

There is no active staging service. The Railway project currently has a
`codex-dev` environment, but it has no services or deployments. Do not treat
staging as deployed until an app service, database, variables, and deployment
trigger are explicitly provisioned there.

### Step 1: Prepare Repository
```bash
# Initialize git if not already
cd waves-portal
git init
echo "node_modules/\n.env\n*.log\nclient/dist/" > .gitignore
git add .
git commit -m "Initial commit — Waves Customer Portal"

# Push to GitHub
gh repo create waves-customer-portal --private --push
```

### Step 2: Create Railway Project
1. Go to https://railway.app and sign in with GitHub
2. Click "New Project" → "Deploy from GitHub Repo"
3. Select your `waves-customer-portal` repository
4. Railway auto-detects Node.js

### Step 3: Add PostgreSQL
1. In your Railway project, click "+ New" → "Database" → "PostgreSQL"
2. Railway automatically sets `DATABASE_URL` for your service

### Step 4: Set Environment Variables
In Railway dashboard → your service → "Variables" tab, add:

```
NODE_ENV=production
JWT_SECRET=<generate with: openssl rand -hex 32>
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=<your auth token>
TWILIO_PHONE_NUMBER=+1941XXXXXXX
TWILIO_VERIFY_SERVICE_SID=VAxxxxxxxxxxxxxxxxxxxxxxxxx
STRIPE_SECRET_KEY=your_stripe_secret_key_here
STRIPE_PUBLISHABLE_KEY=your_stripe_publishable_key_here
STRIPE_WEBHOOK_SECRET=your_stripe_webhook_secret_here
AWS_ACCESS_KEY_ID=AKIAxxxxxxxxxxxxxxxxx
AWS_SECRET_ACCESS_KEY=<your secret>
AWS_REGION=us-east-1
S3_BUCKET=waves-pest-control-photos
CLIENT_URL=https://your-app.railway.app
```

### Step 5: Configure Build & Start
In Railway → Settings:
- **Build Command:** `npm run build && npx playwright install --with-deps chromium`
- **Start Command:** `node server/index.js`
- **Root Directory:** `/` (default)

These are Railway service settings, with Pre-deploy Command
`npm run db:migrate`, Healthcheck Path `/api/health` (timeout 120), restart
policy On Failure (10 retries), draining 30 s and overlap 0.

### Step 6: Run Migrations
In Railway → your service → "Shell" tab:
```bash
cd server && npx knex migrate:latest
```

### Step 7: Custom Domain
1. Railway → Settings → "Custom Domain"
2. Add `portal.wavespestcontrol.com`
3. Add CNAME record in your DNS:
   - Host: `portal`
   - Value: `<your-app>.railway.app`

---

## Twilio Setup

### 1. Create Twilio Account
- Sign up at https://twilio.com
- Get Account SID and Auth Token from Console dashboard

### 2. Get a Phone Number
- Console → Phone Numbers → Buy a Number
- Choose a 941 area code number for local SWFL presence
- Enable SMS capability

### 3. Create Verify Service
- Console → Verify → Services → Create new
- Name: "Waves Customer Portal"
- Channel: SMS
- Code length: 6 digits
- Note the Service SID (starts with VA)

### 4. Messaging Setup
- Console → Messaging → Services → Create
- Add your phone number to the service
- This handles outbound SMS for notifications

**Estimated cost:** ~$1/month for the phone number + $0.0079/SMS sent

---

## Stripe Setup

### 1. Create Stripe Account
- Go to https://dashboard.stripe.com and sign up
- Complete business verification for live mode

### 2. Get API Keys
- Dashboard → Developers → API keys
- Copy the Secret Key (live or test; prefixed `sk_`)
- Copy the Publishable Key (live or test; prefixed `pk_`)
- Use test keys for development first

### 3. Payment Element (Frontend)
The frontend uses Stripe's Payment Element to securely collect card,
Apple Pay, Google Pay, and ACH payments. No separate app ID is needed —
the publishable key drives the client.

### 4. Configure Webhook
- Dashboard → Developers → Webhooks → Add endpoint
- Endpoint URL: `https://portal.wavespestcontrol.com/api/stripe/webhook`
- Events: `payment_intent.succeeded`, `payment_intent.payment_failed`,
  `charge.refunded`, `customer.subscription.updated`,
  `invoice.payment_succeeded`, `invoice.payment_failed`
- Copy the signing secret (prefixed `whsec_`) into `STRIPE_WEBHOOK_SECRET`

### 5. Go Live
- Switch from test keys to live keys in Railway variables
- Verify webhook endpoint is receiving events on the live key
- Run a $1 live test charge end-to-end

**Stripe fees:** 2.9% + $0.30 per card transaction; ACH 0.8% (capped at $5)

---

## AWS S3 Setup (Service Photos)

### 1. Create S3 Bucket
```bash
aws s3 mb s3://waves-pest-control-photos --region us-east-1
```

### 2. Configure CORS
```json
{
  "CORSRules": [{
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedOrigins": ["https://portal.wavespestcontrol.com"],
    "MaxAgeSeconds": 3600
  }]
}
```

### 3. Create IAM User
Create an IAM user with S3 access limited to your bucket.
Use the access key/secret in your environment variables.

---

## DNS / Domain Setup

Add these DNS records for `wavespestcontrol.com`:

| Type  | Host    | Value                          |
|-------|---------|--------------------------------|
| CNAME | portal  | your-app.railway.app           |

SSL is handled automatically by Railway.

---

## Post-Deployment Checklist

- [ ] Database migrations run successfully
- [ ] Twilio test SMS sends correctly
- [ ] Stripe test payment processes
- [ ] Stripe webhook endpoint receives events (check signing secret)
- [ ] Login flow works (send code → verify → dashboard)
- [ ] Service history loads from database
- [ ] Notification preferences save and persist
- [ ] Cron jobs fire at scheduled times
- [ ] Switch Stripe from test keys to live keys
- [ ] Custom domain + SSL configured
- [ ] Rate limiting tested
- [ ] Error monitoring set up (Sentry recommended)
