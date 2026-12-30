# 2026-12-29: Program, what goes down by service and month

**Decision:** Schedule has a Program tab beside SOPs, the same for the office and technicians. The second row is Lawn, Trees, Pest and Mosquito. Lawn and Trees have a slider of months and open on this month; Pest and Mosquito have a slider of visits, because their steps have no month. Each product is a row with its picture, name and amount. A tap opens its picture large, with how to use it and its limits.

**Context:** The owner was on a call with a customer who asked what we were going to put down, and wanted "something I can reference", apart from the SOPs, which are "one way to do it". They saw the pictures of the screen and said to build it. They also corrected a heading of the first picture, "Every lawn": Dimension does not go on every lawn.

**Reasoning:**
- `server/services/program-by-month.js` reads the same program lines as the step cards, so an amount here and on an SOP cannot differ. Nothing is typed twice.
- A pre-emergent says "Mature, dense lawns only", as the lawn program does. Nitrogen in April and May says "Not in North Port".
- A use for one grass only names it. An amount the program does not have says "Check label". January's large patch is the only one, as on the lawn card.
- The lawn months are the 12 visit plan. The 9 visit plan follows date windows and is not shown.

**Revisit if:** customers on 9 visits ask often, or the program gets a month for pest.
