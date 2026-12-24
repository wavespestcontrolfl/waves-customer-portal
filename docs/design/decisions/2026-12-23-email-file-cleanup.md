# 2026-12-23 — Email: stored attachment copies go after 30 days

**Decision** A stored copy of an attached file is deleted 30 days after it was uploaded or last chosen for an email, in the nightly retention run, once the owner turns on `GATE_EMAIL_FILE_CLEANUP`. A copy that a scheduled email still needs stays until 30 days after that email is sent or taken back.
**Why** The owner approved the cleanup (2026-12-23). A sent email keeps its attachments in Gmail, so the copy only serves a draft or a scheduled email; removing a file or discarding a draft left it stored for good.
**Changed** A draft older than 30 days asks for its file to be attached again, in the send's existing words.
