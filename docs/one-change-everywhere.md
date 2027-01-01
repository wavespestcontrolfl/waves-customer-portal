# One change, every place

Owner, 2026-12-29: "moving forward, if we make changes to protocols or to SOPs or to anything in chats", is "everything being updated that needs to be updated collectively".

When a product, a rate, a step or a rule for the field changes, change every place below in the same pull request. In the PR and in the reply to Adam, list each place as changed, or say why it did not need it.

| Place | Where it lives | Follows the plan by itself? |
| --- | --- | --- |
| The plan | `server/config/protocols.json` | It is the source |
| Brief, SOP, SOP library, PDF | Read the plan. A step-by-step card adds words of its own: `server/services/*-card.js`, `client/src/components/protocols/*Card.jsx` | Rates yes, the card's own words no |
| Complete service sheet | `client/src/lib/pest-sheet-rows.js`, `pest-tanks.js`, `roach-sheet-rows.js`, `protocol-sheet-rows.js`, `fast-complete-dosage.js` | No. `one-plan-everywhere.test.js` fails when pest, cockroach, flea or bed bug strengths differ |
| Product catalog, stock and buy list | `products_catalog` (a migration), `server/config/target-rates.js`, `server/config/label-rate-steps.js` | No |
| Customer's service report | `server/config/report-product-copy.js`, `server/services/service-report/` | No |
| Knowledge base: protocols | Read from the plan | Yes |
| Knowledge base: facts | `server/services/email-division/fact-register-data.js`, `chat-facts.js` beside it | No. The same test fails when a fact names a product Waves applies that is not on the plan |
| Knowledge base: field rules and guides | `knowledge_base` articles (a migration), `server/services/film-visit-guide.js` | No |
| Staff documents (handbook, safety rules, offer letter) | Issued in the portal | No. Read them first with `search_staff_documents`: they win over a guide. A change to one is Adam's |
| The ruling | `docs/design/decisions/`, one file each | No |

A lawn product also follows "Lawn protocol data fan-out" in `AGENTS.md`.

A chat with no repository cannot change these. It says so, and says which places wait.
