// Technician reach, as an allow-list (owner ruling 2026-10-02).
//
// Before this, every staff router was OPEN to a technician login unless someone
// remembered to add requireAdmin. Across ~130 routers a few were forgotten
// (call recordings, the SMS log, the knowledge base). This flips the default:
// with GATE_STAFF_DEFAULT_DENY on, a technician-role request reaches a staff
// route ONLY if (method, full path) matches an entry below. Everything else is
// a 403 before the route runs. Admins are never affected.
//
// With the gate OFF (today), nothing is denied; a request that WOULD be denied
// is logged once per route so the production log shows what technicians
// actually use before the flip.
//
// The list is a floor, not the whole story: routers that already scope a
// technician to their own visits/customers (admin-schedule scopeToAssignedTech,
// admin-customers technicianServicesCustomer, tech-track) keep doing so behind
// this gate. A path on this list is "a technician may call this at all", never
// "for any record".
//
// scripts/staff-route-census.js renders the list against every mounted staff
// route into docs/technician-reachable-routes.md; the gates CI job fails when
// that file is stale, so a review always sees the reach a change grants.

const ANY = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const READ = ['GET', 'HEAD'];

// Each entry: methods, a regex over `${req.baseUrl}${req.path}` (no query
// string, trailing slash stripped), and the owner bucket it belongs to.
const TECHNICIAN_ALLOW_LIST = [
  // Session plumbing the admin shell needs for any staff role.
  { bucket: 'session', methods: ANY, pattern: /^\/api\/admin\/auth(\/.*)?$/ },
  { bucket: 'session', methods: ANY, pattern: /^\/api\/admin\/push(\/.*)?$/ },
  // Admin bell: a technician reads its own scoped feed/badge and marks rows read;
  // Done, Reopen, actions, explain, Claude queue, issues and diagnose are admin-only.
  { bucket: 'session', methods: READ, pattern: /^\/api\/admin\/notifications(\/unread-count)?$/ },
  { bucket: 'session', methods: ['PUT'], pattern: /^\/api\/admin\/notifications\/(read-all|[^/]+\/read)$/ },
  { bucket: 'session', methods: ANY, pattern: /^\/api\/tech\/notifications(\/.*)?$/ },
  // Portal usage: the admin shell fires /track on every route change for any
  // staff role (navigation slugs only, validated server-side); /summary is
  // read by a technician as scope=me only (scope=all is a 403 in the router).
  { bucket: 'session', methods: ['POST'], pattern: /^\/api\/admin\/usage\/track$/ },
  { bucket: 'session', methods: READ, pattern: /^\/api\/admin\/usage\/summary$/ },
  // The flag read every staff screen boots from (useFeatureFlag fails closed
  // on a 403 and would switch field features off). The admin-only flag
  // routes under it carry their own requireAdmin.
  { bucket: 'session', methods: READ, pattern: /^\/api\/admin\/feature-flags$/ },

  // Their own iPhone's glasses pass (owner 2026-12-30); the router reads and ends only the caller's own.
  { bucket: 'session', methods: ANY, pattern: /^\/api\/admin\/glasses\/(pass|passes|passes\/[^/]+|last)$/ },

  // Own schedule and visits (the routers scope to the assigned technician).
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/admin\/schedule(\/.*)?$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/admin\/dispatch(\/.*)?$/ },
  // The dispatch facade's job list only (the route pins a technician to their
  // own visits); the route board and insights are admin-only.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/dispatch\/jobs$/ },
  // Access codes of one assigned visit (owner 2026-10-05); the route pins the
  // technician to their own visit. Every other access-codes route is admin-only.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/access-codes\/visits\/[^/]+$/ },
  // The clip a technician adds on Complete service, on their own visit (the router scopes it).
  { bucket: 'own-visits', methods: ['GET', 'HEAD', 'POST', 'DELETE'], pattern: /^\/api\/admin\/social-videos\/visits\/[^/]+\/clip(\/.*)?$/ },
  // Video and Photos on Complete service (GATE_VISIT_CAPTURE, owner 2026-12-27), on their own visit (the router scopes it).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/visit-captures\/visits\/[^/]+(\/captures\/[^/]+)?$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/visit-captures\/visits\/[^/]+\/(video|photos)$/ },
  // Schedule > Reports: past service reports of EVERY customer, read-only (owner 2026-12-20, "Yes, every
  // customer's report"). The route returns name, address, service and the report link: no price, no phone.
  { bucket: 'reports-read', methods: READ, pattern: /^\/api\/admin\/report-archive$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/admin\/visit-closeouts(\/.*)?$/ },
  // The visit's Customer info card (sprinklers, pets): the service pins it to the caller's own visit.
  { bucket: 'own-visits', methods: ['GET', 'HEAD', 'PUT'], pattern: /^\/api\/admin\/visit-customer-info\/[^/]+$/ },
  // Asking for a second contact and taking the ask back. Deciding is admin-only (/api/admin/contact-requests).
  { bucket: 'own-visits', methods: ['GET', 'HEAD', 'POST'], pattern: /^\/api\/admin\/visit-customer-info\/[^/]+\/contact(\/withdraw)?$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/tech\/services(\/.*)?$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/tech\/line(\/.*)?$/ },
  // Follow-ups on Schedule (owner 2026-12-27): their own open, held and to-book visits, with no price or phone number.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/follow-ups$/ },
  // Instant answers (next stop, access notes, last treatment): read-only, and the
  // service pins every answer to the caller's own visits (tech-answers.js).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/answers(\/.*)?$/ },
  // Vision Snap-to-ID (GATE_TECH_SNAP_ID, dark by default; stateless photo ID + Waves protocol lookup).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/snap-id$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/snap-id\/(analyze|read)$/ },
  // What the person did with their own Diagnose read; the service pins it to the login that made it.
  { bucket: 'own-visits', methods: ['PATCH'], pattern: /^\/api\/tech\/snap-id\/read\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i },
  // A photo of a past visit's diagnosis; the route checks the login services that customer.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/snap-id\/read\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/photo\/[^/]+$/i },
  // What Use picked, checked again for one of their own stops when its finish screen opens.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/snap-id\/visit\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/uses$/i },
  // Morning route mix plan, SDS directory, and pure mix/spreader/T&S calculators:
  // read-only / stateless, pinned to the caller's own visits (tech-mix-plan.js).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/mix-plan(\/sds-index)?$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/mix-plan\/calculate$/ },
  // Wave 1 dark AI spot-treatment evaluator (GATE_FIELD_AI_SPOT_MIX, owner 2026-12-08; scoped to own assigned visit).
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/spot-mix\/evaluate$/ },
  // Voice-to-text for every staff mic (GATE_SERVER_DICTATION): returns only the words the
  // caller spoke; a customer or visit id only steers spelling hints, never returns data.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/dictation\/availability$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/dictation$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/dictation\/tidy$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/dictation\/outcome$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/dictation\/when$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/tech\/field-lead(\/.*)?$/ },
  // Field Tech Hub Emergency SOS office alert & 1-tap field tip flag (owner 2026-11-28).
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/sos\/(alert|field-flag)$/ },
  // Message office (GATE_OFFICE_CHAT): the technician's own thread with the owner; the router pins it to his login.
  { bucket: 'own-visits', methods: ['GET', 'HEAD', 'POST'], pattern: /^\/api\/tech\/office-chat$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/office-chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/got-it$/i },
  // Technician estimate tool (GATE_TECH_ESTIMATES + the technician's own switch; the router answers 404 otherwise):
  // the setup read, the list-price preview, saving a draft, and reading his OWN drafts (the router filters to the
  // caller's tool rows; any other id is a 404). It sends nothing; a customer is checked against his route.
  { bucket: 'estimates', methods: READ, pattern: /^\/api\/tech\/estimates\/setup$/ },
  { bucket: 'estimates', methods: ['POST'], pattern: /^\/api\/tech\/estimates\/price$/ },
  { bucket: 'estimates', methods: ['POST'], pattern: /^\/api\/tech\/estimates$/ },
  { bucket: 'estimates', methods: READ, pattern: /^\/api\/tech\/estimates$/ },
  { bucket: 'estimates', methods: ['POST'], pattern: /^\/api\/tech\/estimates\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/send$/i },
  { bucket: 'estimates', methods: READ, pattern: /^\/api\/tech\/estimates\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i },
  // Walk-up Quote QR scoped full estimator (GATE_WALKUP_TECH_ESTIMATE + technicians.can_create_estimates;
  // every intake route pins customer/estimate/recipient strictly to the caller's own unexpired intake row).
  // discounts: the set discounts a technician may give, by name and amount; empty while GATE_TECH_ESTIMATE_DISCOUNTS is off.
  { bucket: 'estimates', methods: READ, pattern: /^\/api\/tech\/walkup-estimates\/(setup|mine|discounts)$/ },
  { bucket: 'estimates', methods: READ, pattern: /^\/api\/tech\/walkup-estimates\/pricing-config\/[a-z0-9_]+$/ },
  { bucket: 'estimates', methods: ['POST'], pattern: /^\/api\/tech\/walkup-estimates\/intakes$/ },
  { bucket: 'estimates', methods: READ, pattern: /^\/api\/tech\/walkup-estimates\/intakes\/(?:estimate-|visit-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i },
  { bucket: 'estimates', methods: ['POST'], pattern: /^\/api\/tech\/walkup-estimates\/intakes\/(?:estimate-|visit-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(property-lookup|turf-preview|calculate-estimate|estimates|send)$/i },
  { bucket: 'estimates', methods: ['PUT'], pattern: /^\/api\/tech\/walkup-estimates\/intakes\/(?:estimate-|visit-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/estimates\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i },
  { bucket: 'estimates', methods: READ, pattern: /^\/api\/tech\/walkup-estimates\/intakes\/(?:estimate-|visit-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/estimates\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/edit-source$/i },
  // An estimate already out, for a customer on their route (services/tech-estimate-actions.js): the follow-up text and its
  // draft, extend, mark won, a loss with its reason, and deleting a draft. The router keeps everything else for an admin.
  { bucket: 'estimates', methods: READ, pattern: /^\/api\/admin\/estimates\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/follow-up-draft$/i },
  { bucket: 'estimates', methods: ['POST'], pattern: /^\/api\/admin\/estimates\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(follow-up|extend|mark-accepted)$/i },
  { bucket: 'estimates', methods: ['PATCH', 'DELETE'], pattern: /^\/api\/admin\/estimates\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i },
  // Review link by text (GATE_STAFF_REVIEW_TEXT): only a customer of his own visits in the last 60 days, by visit id.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/review-text\/(setup|customers|prepare)$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/review-text\/(send|ai-options)$/ },
  // The review code of his own finished visit: a link to show, nothing sent.
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/visit-review-code\/[0-9a-f-]{36}$/i },
  // Quote link by text (GATE_WALKUP_LINK_TEXT): the person types their own number; no customer is read or shown.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/walkup-link-text\/setup$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/walkup-link-text\/?$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/tech\/lawn-diagnostic(\/.*)?$/ },
  // Field Tech Hub Bug Snap-to-ID (GATE_TECH_FIELD_PHOTO_ID, dark by default; read-only vision).
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/pest-id$/ },
  // Monthly Scorecard v2 automated payday truck photo check (GATE_TECH_TRUCK_PHOTO_CHECK, dark by default; pinned to req.technicianId).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/truck-photo-check\/status$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/truck-photo-check$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/tech\/truck-photo-check\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(retake|disagree)$/i },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/tech\/social(\/.*)?$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/admin\/projects(\/.*)?$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/admin\/treatment-plans(\/.*)?$/ },
  // Lawn assessment: the field flow only (the router scopes each of these to
  // the technician's own route/customers; reset-baseline is requireAdmin).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/lawn-assessment\/customers$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/lawn-assessment\/(assess|confirm|irrigation-capture|mowing-day)$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/lawn-assessment\/photos\/[^/]+\/original$/ },
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/lawn-assessment\/(service|history|baseline|latest)\/[^/]+$/ },
  // Consultation outcome on a visit (the router pins it to the assigned tech).
  { bucket: 'own-visits', methods: ['GET', 'HEAD', 'POST'], pattern: /^\/api\/admin\/consultations\/[^/]+\/outcome$/ },
  // The estimate that belongs to an assessment visit, read-only (the router
  // pins it to the assigned tech and to an assessment; no estimate token).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/consultations\/[^/]+\/estimate$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/admin\/customers(\/.*)?$/ },
  // Intelligence Bar: the router hard-pins a technician token to the isolated
  // tech context (admin-intelligence-bar.js ~2605) and executes tools under
  // that role/context scope, so every route may be reached; the scoping is
  // the router's.
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/admin\/intelligence-bar(\/.*)?$/ },
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/(services|technicians|discounts)$/ },
  // Whether multi-discount stacking is live: a global feature-flag read (no
  // customer data) that the checkout and appointment discount pickers boot
  // from; it fails closed to single-discount behaviour on a 403.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/discounts\/stacking$/ },
  // Not on the list: estimate reads (schedule-source returns lead PII and
  // pricing with no visit to scope by) and the estimator (its /verify persists
  // field overrides; the Field Estimator UI is admin-only). Codex #5568 r3.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/protocols(\/.*)?$/ },
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/admin\/protocols\/job-card(\/.*)?$/ },
  // "This step is wrong" on the SOP of a visit. The route pins it to the technician's own visit; closing a report is requireAdmin.
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/protocols\/visit-sop\/[^/]+\/reports$/ },
  // Mix safety rules (owner 2026-11-27): the tech reads them for the tank (no customer data). Writes are requireAdmin.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/product-mix-rules(\/check)?$/ },
  // Neighborhood gate codes from a visit (owner 2026-10-03): add a code that
  // worked, or say one on file worked or is wrong. The router pins both to a visit on the
  // technician's own route; the directory itself stays admin-only.
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/neighborhood-access\/visits\/[^/]+\/entries(\/[^/]+\/(worked|wrong))?$/ },
  // The neighborhood's name on the page of a customer on their route (owner 2026-12-30), never its codes.
  // The customer page's open requests: read them, and close one with no email to the customer (routes/admin-requests.js).
  { bucket: 'own-visits', methods: ['PATCH'], pattern: /^\/api\/admin\/requests\/[^/]+$/ },
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/requests(\/[^/]+\/photos)?$/ },
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/neighborhood-access\/customers\/[^/]+\/properties$/ },
  // Their Gates tab (owner 2026-12-27): the neighborhoods of their own stops from yesterday to tomorrow, and a code added or corrected there.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/neighborhood-access\/mine$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/neighborhood-access\/mine\/[^/]+\/entries$/ },
  { bucket: 'own-visits', methods: ['PATCH'], pattern: /^\/api\/admin\/neighborhood-access\/mine\/entries\/[^/]+$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/community-gates\/visits\/[^/]+\/(report|track)$/ },
  // Pay at the visit (owner: card on file, pay after the first visit).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/invoices\/[^/]+$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/invoices\/[^/]+\/(charge-card|charge-card-quote)$/ },
  // Billing by a technician whose Can handle billing switch is on (GATE_TECH_BILLING, owner 2026-12-22): the
  // routes check the switch and that the invoice's customer is on their route (tech-billing.js).
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/invoices\/[^/]+\/(record-payment|void)$/ },
  // The Invoices page of one customer on their route (owner 2026-12-30): list, create, edit, send, schedule, receipt, files and reminders (tech-invoices.js), account credit and payment plans (tech-credit-plans.js).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/invoices(\/[^/]+\/(recipients|followup|attachments|attachments\/[^/]+\/url)|\/service-records\/[^/]+)?$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/invoices(\/[^/]+\/(send|schedule-send|send-receipt|attachments|followup\/(pause|resume)|apply-credit|payment-plan|payment-plan\/cancel|annual-prepay))?$/ },
  { bucket: 'own-visits', methods: ['PUT'], pattern: /^\/api\/admin\/invoices\/[^/]+$/ },
  { bucket: 'own-visits', methods: ['DELETE'], pattern: /^\/api\/admin\/invoices\/[^/]+\/(attachments\/[^/]+|annual-prepay)$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/customers\/[^/]+\/(dunning-schedule\/(pause|resume)|resume-service|annual-prepay|annual-prepay-invoice)$/ },
  // A prepaid year billed or recorded (owner 2026-12-30, tech-annual-prepay.js), and the deposit on file its form takes off.
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/customers\/[^/]+\/deposit-credit$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/pricing-config\/(estimate|quick-quote)$/ },
  // Job costs (/api/admin/job-costs) are not on the list (owner 2026-10-03,
  // "narrow"): per-job cost and margin data is the owner's.
  // Tap to Pay at the visit: the technician mints the handoff (the route
  // checks the invoice's customer is on their route); the terminal-scoped
  // token does the rest. /capture is admin-only.
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/stripe\/terminal\/handoff$/ },
  // Visual service notes on a job (visibility and customer caption stay admin).
  { bucket: 'own-visits', methods: ANY, pattern: /^\/api\/jobs\/[^/]+\/visual-moments$/ },
  { bucket: 'own-visits', methods: ['PATCH', 'DELETE'], pattern: /^\/api\/visual-moments\/[^/]+$/ },
  // The tech's own weekly count of clips marked OK to post (no customer data).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/tech\/visual-moments\/clip-week$/ },
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/service\/records\/[^/]+\/validate-photo-chain$/ },

  // Own timesheet. The timesheet dispute and own mileage are not on the list
  // (owner 2026-11-04, D5 A): the dispute router is admin-only and no
  // technician screen offers it, and no technician mileage route exists.
  // Admin timetracking is narrowed to the exact 3 technician-reachable routes
  // (dashboard own-status feed, roster read, and own photo upload) so future
  // routes added under /api/admin/timetracking fail closed for technicians.
  { bucket: 'own-time', methods: ANY, pattern: /^\/api\/tech\/timetracking(\/.*)?$/ },
  { bucket: 'own-time', methods: READ, pattern: /^\/api\/admin\/timetracking$/ },
  { bucket: 'own-time', methods: READ, pattern: /^\/api\/admin\/timetracking\/technicians$/ },
  { bucket: 'own-time', methods: ['POST'], pattern: /^\/api\/admin\/timetracking\/technicians\/[^/]+\/photo$/ },

  // Texts with customers on their own visits: admin-communications scopes a
  // technician's inbox, sends, drafts and read-marks to customers on their
  // route (technicianCustomerGuard / technicianCustomerIdsSubquery). This
  // list closes the routes a technician has no business calling at all:
  // stats, the compliance export, outbound calls from the business line,
  // and link library configuration.
  // Quick Links (owner 2026-12-21, "build all"): the link builders make a link only for a customer on the
  // technician's own route, and for a text only while
  // GATE_TECH_QUICK_LINK_TEXTS is on (services/tech-quick-links.js).
  { bucket: 'own-texts', methods: ['POST'], pattern: /^\/api\/admin\/communications\/(customer|reschedule|reservice|moving)-link$/ },
  { bucket: 'own-texts', methods: READ, pattern: /^\/api\/admin\/communications\/(log|unread-count|link-library|agent-draft)$/ },
  { bucket: 'own-texts', methods: ['POST'], pattern: /^\/api\/admin\/communications\/(sms|attach|messages\/read|send-prep|send-howto|send-welcome|rewrite-sms|ai-draft|name-check)$/ },
  { bucket: 'own-texts', methods: READ, pattern: /^\/api\/admin\/communications\/blocked-numbers$/ },
  // Analyze photos a customer texted, read the result (owner 2026-12-23), and send the report (owner 2026-12-24); the router holds a
  // technician to customers they may text, to a send for their own route, and to these routes (services/tech-photo-assessments.js).
  { bucket: 'own-texts', methods: ['POST'], pattern: /^\/api\/admin\/photo-assessments\/(lawn|pest|tree_shrub)$/ },
  { bucket: 'own-texts', methods: READ, pattern: /^\/api\/admin\/photo-assessments\/(lawn|pest|tree_shrub)\/[^/]+$/ },
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/photo-assessments\/visit\/[^/]+\/photos$/ },
  { bucket: 'own-texts', methods: ['POST'], pattern: /^\/api\/admin\/photo-assessments\/(lawn|pest)\/[^/]+\/send-report$/ },
  // The line a text to this number leaves from (the composer's server-chosen
  // sender); it returns one of the business's own lines, never customer data.
  { bucket: 'own-texts', methods: READ, pattern: /^\/api\/admin\/communications\/sender$/ },
  // The single-draft read the SMS tab uses (the router scopes it to the
  // technician's customers); list and stats are admin-only in the router.
  { bucket: 'own-texts', methods: READ, pattern: /^\/api\/admin\/drafts\/[^/]+$/ },
  // SMS template reads only (never /issues, which returns cross-customer audit_log rows).
  { bucket: 'own-texts', methods: READ, pattern: /^\/api\/admin\/sms-templates(\/(?!issues(\/|$))[^/]+(\/variants)?)?$/i },

  // Promises and reschedule proposals (the Promises tab, the field cards).
  { bucket: 'promises', methods: ANY, pattern: /^\/api\/admin\/call-recordings\/(commitments|proposals)(\/.*)?$/ },
  { bucket: 'promises', methods: ['POST'], pattern: /^\/api\/admin\/call-recordings\/calls\/[^/]+\/commitments$/ },
  { bucket: 'promises', methods: READ, pattern: /^\/api\/admin\/call-recordings\/blocked$/ },

  // The field app's review-request trigger after a visit (the router already
  // scopes a technician to those two POSTs; everything else there is admin).
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/review-requests\/(trigger|tech-trigger)$/ },
  // The completion panel's "when will the review ask go out" preview (a
  // service-type lookup, no customer data; registered before admin-reviews'
  // admin-only guard).
  { bucket: 'own-visits', methods: READ, pattern: /^\/api\/admin\/reviews\/send-time-preview$/ },

  // Documents, pay and growth.
  { bucket: 'documents', methods: ANY, pattern: /^\/api\/tech\/staff-documents(\/.*)?$/ },
  // A technician's own finalized pay stubs (owner 2026-10-28; inside "pay and growth" of the
  // 2026-10-02 ruling). The router scopes both reads to req.technicianId. Pay runs, W-4s and tax forms stay admin-only.
  { bucket: 'pay-growth', methods: READ, pattern: /^\/api\/tech\/payroll\/checks(\/[^/]+\/stub)?$/ },
  // A technician's own rewards scoreboard (GATE_TECH_REWARDS_SCOREBOARD, owner 2026-11-20, Tech Rewards Plan D5-4). The router
  // reads only req.technicianId and refuses any other id with 403. Under the board, their own yearly pay statement (D5-6).
  { bucket: 'pay-growth', methods: READ, pattern: /^\/api\/tech\/rewards-scoreboard(\/availability|\/year-statement)?$/ },
  // Their own weekly challenge pick and their own perk pop-up (owner 2026-12-22). The router pins both to the caller.
  { bucket: 'pay-growth', methods: ['POST'], pattern: /^\/api\/tech\/rewards-scoreboard\/(challenge|perks\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/seen)$/i },

  // Knowledge base: read, and ask. Never write, verify, or run paid jobs.
  { bucket: 'knowledge-read', methods: READ, pattern: /^\/api\/admin\/kb(\/[^/]+)?$/ },
  { bucket: 'knowledge-read', methods: READ, pattern: /^\/api\/admin\/kb\/stats$/ },
  { bucket: 'knowledge-read', methods: READ, pattern: /^\/api\/admin\/knowledge(\/.*)?$/ },
  { bucket: 'knowledge-read', methods: ['POST'], pattern: /^\/api\/admin\/knowledge\/query$/ },
  { bucket: 'knowledge-read', methods: ANY, pattern: /^\/api\/tech\/knowledge(\/.*)?$/ },
  { bucket: 'knowledge-read', methods: READ, pattern: /^\/api\/knowledge(\/.*)?$/ },
  // Field wiki reads (review, tier, update and generate carry requireAdmin).
  { bucket: 'knowledge-read', methods: READ, pattern: /^\/api\/admin\/wiki(\/.*)?$/ },

  // Equipment and inventory: read only.
  { bucket: 'equipment-read', methods: READ, pattern: /^\/api\/admin\/equipment(-systems|-maintenance)?(\/.*)?$/ },
  // Inventory reads are the stock and field set only (owner 2026-10-03,
  // "narrow"): the product list (router-stripped of prices and vendor rows),
  // the stats projection, the forecast and the restock queue (spend stripped
  // by the router). Vendors, price history, price-sync, approvals, scrape
  // jobs, aliases, movements (rows carry costUsed), service-usage,
  // protocol-health, the label tools and the unit-review queue (an admin-only
  // tab: its one action is an admin write) are admin-only.
  { bucket: 'equipment-read', methods: READ, pattern: /^\/api\/admin\/inventory(\/(stats|waveguard-forecast|restock-requests|order-catalog|photos))?$/ },
  // Two field writes a technician keeps (owner 2026-10-03; Order screen 2026-12-21).
  // Both file a restock REQUEST only: the route records the requesting technician
  // (created_by), dedupes against a live request, strips office/price fields, and
  // never moves stock. Receiving, marking ordered, cancelling and stock adjustments
  // stay admin-only.
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/inventory\/waveguard-forecast\/[^/]+\/restock-request$/ },
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/inventory\/restock-requests$/ },
  // Ask for something that is not listed (owner 2026-12-23). The router pins it to the signed-in technician; answering is the office's.
  { bucket: 'own-visits', methods: ['POST'], pattern: /^\/api\/admin\/inventory\/item-asks$/ },
  // Their own cart on Schedule (owner 2026-12-23): every route acts on the signed-in technician's lines only and sends no price
  // (services/procurement/tech-cart.js). Approve and Decline (/decide) are the office's.
  { bucket: 'own-cart', methods: READ, pattern: /^\/api\/admin\/inventory\/tech-cart$/ },
  { bucket: 'own-cart', methods: ['POST'], pattern: /^\/api\/admin\/inventory\/tech-cart\/(lines|order|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/count)$/i },
  // Order on a product of the Complete service sheets (services/procurement/quick-order.js, owner 2026-12-28): the same cart, in two taps.
  { bucket: 'own-cart', methods: ['GET', 'HEAD', 'POST'], pattern: /^\/api\/admin\/inventory\/quick-order$/ },
  // Truck check (docs/tool-inventory-tracker-scope.md): a
  // technician reads their own truck's kit and records a check of it. The
  // route resolves the truck from the login (the equipment row with category
  // vehicle assigned to req.technicianId), never from the body. Marking a tool
  // lost or retired stays an admin write on the alert.
  { bucket: 'own-truck', methods: ['GET', 'HEAD', 'POST'], pattern: /^\/api\/tech\/truck-check$/ },
  { bucket: 'own-truck', methods: ['POST'], pattern: /^\/api\/tech\/truck-check\/photos$/ },
  // The insurance card of the login's own truck, and no other company file (services/truck-insurance.js, owner 2026-12-31).
  { bucket: 'own-truck', methods: READ, pattern: /^\/api\/tech\/truck-check\/insurance$/ },
  // The Truck page: the route gives a technician only their own truck and visits. /ready is how many SiteOne orders wait, a number.
  { bucket: 'own-truck', methods: READ, pattern: /^\/api\/tech\/truck-day(\/ready)?$/ },
  // Its Count, Find gas and Add stop: the route acts on the login's own truck and day, whatever the request names (tech-truck-day.js).
  // Picked up says an order the page shows them was collected.
  { bucket: 'own-truck', methods: ['POST'], pattern: /^\/api\/tech\/truck-day\/(count|gas|stops|stops\/preview|picked-up)$/ },
  // Sprayer calibration stays admin-only for now (owner 2026-10-03: not set
  // up yet; revisit when it is).
];

function normalizePath(req) {
  const full = `${req.baseUrl || ''}${req.path || ''}`;
  const trimmed = full.length > 1 ? full.replace(/\/+$/, '') : full;
  return trimmed || '/';
}

// Added for a technician whose Can use office messages switch is on (services/tech-messages.js, owner 2026-12-22).
// Each route checks the switch itself too (officeMessagesAccess).
const OFFICE_MESSAGES_ALLOW_LIST = [
  { bucket: 'office-messages', methods: ['POST'], pattern: /^\/api\/admin\/communications\/(call|conversations\/triage)$/ },
  { bucket: 'office-messages', methods: READ, pattern: /^\/api\/ai\/admin\/calls$/ },
  { bucket: 'office-messages', methods: READ, pattern: /^\/api\/admin\/call-recordings\/(audio\/[^/]+|calls\/[^/]+\/intelligence)$/ },
  { bucket: 'office-messages', methods: READ, pattern: /^\/api\/admin\/voicemail\/(summary|returned)$/ },
  { bucket: 'office-messages', methods: ['POST', 'DELETE'], pattern: /^\/api\/admin\/voicemail\/[^/]+\/done$/ },
  // The Portal tab: its list, a thread, an answer and Mark handled (one route for each kind of item; a request's is own-visits above).
  { bucket: 'office-messages', methods: READ, pattern: /^\/api\/admin\/portal-inbox(\/summary|\/messages\/[^/]+)?$/ },
  { bucket: 'office-messages', methods: ['POST'], pattern: /^\/api\/admin\/portal-inbox\/(reply|messages\/[^/]+\/handled)$/ },
  { bucket: 'office-messages', methods: ['PUT'], pattern: /^\/api\/ai\/admin\/escalations\/[^/]+$/ },
  { bucket: 'office-messages', methods: ['PUT'], pattern: /^\/api\/admin\/notifications\/[^/]+\/done$/ },
  // The Queue's lead follow-ups.
  { bucket: 'office-messages', methods: READ, pattern: /^\/api\/admin\/leads\/followup-queue$/ },
  { bucket: 'office-messages', methods: ['POST'], pattern: /^\/api\/admin\/leads\/followup-queue\/dismiss$/ },
];

function technicianMayReach(method, fullPath, { officeMessages = false } = {}) {
  const m = String(method || '').toUpperCase();
  const listed = (list) => list.some((e) => e.methods.includes(m) && e.pattern.test(fullPath));
  return listed(TECHNICIAN_ALLOW_LIST) || (officeMessages && listed(OFFICE_MESSAGES_ALLOW_LIST));
}

function staffDefaultDenyEnabled() {
  try {
    return require('../config/feature-gates').isEnabled('staffDefaultDeny');
  } catch {
    return false;
  }
}

// Once per (method, route template) per process, and bounded. The key is the
// route Express actually matched (req.baseUrl + req.route.path, read when the
// response finishes), so every parameter position is its template name and a
// technician varying any path value — ids, phone numbers, or a plain
// lowercase word — maps to the same key (codex #5568 r1 P2, r10 P2). A request
// no route matched keys as one '(unmatched)' per method. The set also stops
// growing at SHADOW_LOG_CAP keys (one final line says so).
const SHADOW_LOG_CAP = 200;
const shadowLogged = new Set();
function shadowRouteKey(method, req) {
  const route = req.route && req.route.path;
  if (route === undefined || route === null) return `${method} (unmatched)`;
  return `${method} ${req.baseUrl || ''}${String(route)}`;
}

function shadowLogOnce(key) {
  if (shadowLogged.has(key)) return;
  if (shadowLogged.size >= SHADOW_LOG_CAP) {
    if (!shadowLogged.has('__cap__')) {
      shadowLogged.add('__cap__');
      try {
        require('../services/logger').warn(`[staff-scope] would-deny log reached ${SHADOW_LOG_CAP} distinct route shapes; further shapes are not logged`);
      } catch { /* logging never blocks a request */ }
    }
    return;
  }
  shadowLogged.add(key);
  try {
    require('../services/logger').info(`[staff-scope] would-deny technician ${key} (GATE_STAFF_DEFAULT_DENY off)`);
  } catch { /* logging never blocks a request */ }
}

// Middleware step. Call AFTER req.techRole is set. Admins pass untouched.
// Returns true when it responded (denied), false to continue.
function enforceTechnicianScope(req, res) {
  // Every non-admin staff role is scoped. adminAuthenticate admits only admin
  // and technician today; a future role is denied by default, not skipped.
  if (req.techRole === 'admin') return false;
  const method = String(req.method || 'GET').toUpperCase();
  const fullPath = normalizePath(req);
  if (technicianMayReach(method, fullPath, { officeMessages: req.technician?.can_use_office_messages === true })) return false;
  if (!staffDefaultDenyEnabled()) {
    // Keyed on the matched route template once the response is done; a
    // request reaching here through several staff routers logs once.
    if (!req._staffScopeShadowArmed && res && typeof res.once === 'function') {
      req._staffScopeShadowArmed = true;
      res.once('finish', () => shadowLogOnce(shadowRouteKey(method, req)));
    }
    return false;
  }
  res.status(403).json({ error: 'Admin access required', code: 'TECHNICIAN_SCOPE' });
  return true;
}

module.exports = {
  TECHNICIAN_ALLOW_LIST,
  OFFICE_MESSAGES_ALLOW_LIST,
  technicianMayReach,
  enforceTechnicianScope,
  normalizePath,
  shadowRouteKey,
  SHADOW_LOG_CAP,
  _shadowLoggedForTests: shadowLogged,
};
