---
name: better-microcopy
description: Write, change or review the words on any portal screen (admin, technician or customer) such as buttons, dialogs, forms, settings, empty states, errors and feedback. Checks the words against what the code does. Not for blog posts, marketing, texts or emails (waves-content).
---

# Better Microcopy

## Waves rules come first

The method below is general. Where it disagrees with a Waves rule, the Waves rule wins. Load `waves-design` for the screen itself.

- **Staff buttons stay short.** One word when it is clear ([rule 2](../../../docs/design/admin-ui-consistency-contract.md#phone-first-standard)). When the action reaches further than the button says, put the count or the consequence in the confirm step, not in a longer button.
- **No explanatory text on staff screens.** A fact the method tells you to restore goes only in an error, a warning, safety information, money owed or a confirm step. If a label needs explaining, rename the label.
- **Pop-ups close with an X**, never the word Close.
- **Customer screens** follow the [customer style guide](../../../docs/design/customer-doc-style-guide.md). Never cut prices, what is included, dates, deadlines, legal terms, permission wording for texts and calls, or product and safety information.
- **Ask Adam before changing** legal, consent, price, guarantee, safety or chemical wording, or anything a customer or job applicant reads. Show it as before and after.
- **Change every copy.** Search for the old words in tests, in the Spanish strings and in code that matches on the text.

## Read the code first

Follow the button to its handler, its route and its service. Write down what it changes, who sees the change and whether it can be undone. Then check the words say so. Two real misses this finds:

- "Delete this photo?" on an estimate, when the photo also leaves the customer's estimate.
- "Something went wrong" after a save, when the person needs to know what did not save and whether to press it again.

If the connection dropped, the app does not know whether the action happened. Do not say it failed. Offer a retry only when the server makes a second try safe.

# The method

Help someone predict what happens next. A shorter version that changes the answer fails.

## Read the screen

Start with the user’s task, the surrounding controls, and the actual behavior. When code is available, check the handler, state changes, and existing strings. A screenshot alone cannot establish behavior. If a missing fact would change the decision, ask one focused question or flag the gap outside the UI. Never guess a policy, deadline, or guarantee.

## Write the controls first

Name the immediate action and its target. Replace a vague confirmation with the verb that distinguishes the choices. Separate requesting from joining, opening a picker from executing a command, and closing from declining. Follow the product’s terms, capitalization, shortcuts, and platform conventions.

Cover the body. Read the title, current values, and controls. What could someone still misunderstand? Restore only those facts. Cut instructions that narrate the controls, repeated questions, and generic reassurance. Omit a whole text slot when it adds nothing. Leave good copy unchanged.

## Keep the facts that change the decision

Use only the checks relevant to this screen.

- **Scope.** Name the affected object, account, or count. In a table distinguish selected rows, the page, all matches, and the workspace. If the action includes more than the selection, state the actual scope. For exports, keep the file format, unexpected fields, recipient, delivery method, and expiry.
- **Access.** Separate role, seat cost, and sign-in status. State who gains which rights, what stays restricted, and when sharing starts. Split rules by trigger when powers change. Combine time periods when the rule stays the same. Keep the qualifying noun when shortening would broaden access.
- **Commitment.** For cancellations, check when access ends, whether renewal stops, what is refunded, and what is still due. State each known outcome explicitly, with applicable dates and amounts. Distinguish removing, moving to trash, and permanent loss. Say who can recover what and until when. Keep surprises visible before commitment.
- **State.** Distinguish first use, no matches, loading, and failure. Offer the available next step. For errors, name what failed, what survived if known, and how to recover. Match feedback to pending, sent, or delivered. Keep a real undo window explicit. Never invent a retry, timer, or control.

## Return the work

For a build, edit in place. Preserve behavior, accessible names, required wording, confirmations, localization keys, placeholders, and plurals. Check long values, empty fields, and singular and plural counts.

For copy alone, return one version in screen order, in the requested format, without commentary or empty slots. For review, explain which text can go and what the retained words prevent someone from misunderstanding. Keep optional redesign separate.

Before returning, silently compare the result with the source facts. Check every actor, restriction, amount, time, and recovery path. Restore any missing consequence at the point of choice. Then remove duplicate statements of the same fact.

## Source

Adapted from [rileycx/better-microcopy](https://github.com/rileycx/better-microcopy) at commit f9b2acd, by Riley Hennigh, 0BSD license. The method section is unchanged. The Waves sections above it are ours.
