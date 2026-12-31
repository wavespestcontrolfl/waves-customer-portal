# December 30, 2026: The portal starts repeating Claude jobs

**Decision:** The portal keeps the list of repeating Claude jobs and starts each one on the owner's first Claude account, then on his second if the first does not begin. The weekly flaky test job is the first; the others move once it has worked on both accounts. [How it works](../../claude-jobs.md).

**Context:** A scheduled task belongs to one Claude account. If that account is out of usage, the run is lost and nobody is told. The owner: "We run the portal, and then we use either Claude session", then "Set it up on my CPU within the portal."

**Reasoning:** A run is a check like the ones chats promise, so it uses the same Agents tabs and the same bell. Claude does not say whether an account has usage left, so the portal waits for the session to report instead. The portal holds one start key for each account and never a Claude login. The start names a job and gives no instructions; the instructions are in the repository.

**Design choices nobody asked for:** a job nobody started has Retry before Drop on its card (the other choice was Drop alone); an upcoming job shows its start time, not the time its answer is due.

**Limits:** One-time checks stay with their own chat, on its account.

**Revisit if:** Anthropic changes how scheduled tasks are started, or says two accounts may not be used this way.
