# 2026-12-25 — Email: pictures show in the email

**Decision** A picture placed in an email's text shows in its place, and an attached picture shows under the text at the width of the email. The file buttons stay. When some do not load, the email says so and offers Retry. In a reply, "Show their message" asks for its pictures only once it is opened.

**Why** The page never asked Gmail for these pictures, so each one in the text showed as broken and an attached one had to be downloaded to be seen.

**How** `GET /api/admin/email/message/:id/pictures` (`server/services/email/email-pictures.js`), asked only for an email that has pictures.
