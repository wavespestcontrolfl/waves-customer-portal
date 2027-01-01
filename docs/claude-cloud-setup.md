# Set up a Claude account for cloud work

Adam has two Claude accounts, and Claude syncs nothing between them (owner 2026-12-31). Do this once on each, and both give a chat the same machine, rules and portal. Only Adam changes an account's settings.

## 1. The environment

At claude.ai/code, open the environment menu, add an environment (or edit the one there is) and set:

| Setting | Value |
| --- | --- |
| Name | `waves-portal-and-astro` |
| Repositories, where the form asks | `waves-customer-portal` and `wavespestcontrol-astro` |
| Network access | Full |
| Setup script | the one line below, and nothing else |
| Network secret | host `portal.wavespestcontrol.com`, with this environment's own portal key |

```
bash waves-customer-portal/scripts/cloud-setup.sh || true
```

- **The key:** in the portal, Settings > Account > Access, name a key after the account, tap Create and copy it. Save it only as the network secret, as a Bearer token. Never use one key in two places, and never put it in the script, a variable or a chat. When its row shows an end date, tap Renew before then and save the new one here.
- **GitHub:** the account must be connected to GitHub with access to both repositories.
- Use this environment only for chats that have the portal repository. Without it the line does nothing, and the machine Claude then saves has no Node 26.

## 2. The portal's repeating jobs

Make the `Portal job` task in that environment: [Repeating Claude jobs](claude-jobs.md#set-up-once-on-each-claude-account), with its two values in Railway. `Portal answers` is made once, on one account only.

## 3. Check it

Start a new chat there with both repositories and say: "Run `node -v`, tell me whether your start-up notes say to read docs/whats-true-now.md, and look up today's schedule in the portal." It should answer Node 26, yes, and the schedule.

## When the script changes

Change `scripts/cloud-setup.sh` in a pull request. The pasted line stays the same on both accounts.

Claude runs the line on a new machine, saves that machine and reuses it for about two days, so a new chat can start on the older setup. `scripts/cloud-setup.sh` writes down which version ran. At the start of a chat `scripts/agent-fresh-check.js` compares it with the repository and, when it is older, tells the chat to run the new one. Two limits:

- It needs the repository's hooks. A project's cloud thread runs none, so there a change can take about two days.
- To change it everywhere at once, Adam edits the setup script box, for example by adding a space: Claude then builds the machine again.

The script never stops a chat: when a step fails, it says so and the chat starts with what is there.
