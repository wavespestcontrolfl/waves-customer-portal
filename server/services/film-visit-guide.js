'use strict';

// How to film a visit, in the shape of the staff articles beside it (SOPs, Guides). What may be filmed is the Employee Handbook's
// "Camera glasses" and the Offer Letter's "Field photos, video and marketing consent": change those first, then this.
const CONTENT = `
## Before you film
- Ask the customer first, inside a home or a fenced yard. Tell them the video has sound
- Safety glasses go on when you spray. Meta glasses do not replace them

## Film
- Talk only when you are alone and nobody else can be heard
- Say what you see, what you did and what you used
- Stop before you talk with anyone, and when anyone comes close enough to be heard
- Never say a customer's name, address, gate code or alarm code
- Show what you treated, what you found, before and after
- Walk slowly and hold on each spot
- 5 minutes at most. The app reads no further
- Stop at once if anyone asks

## Never film
- People or children
- Conversations, phone calls or a voice from another room or yard
- House numbers, license plates, mailboxes or pools
- Screens, papers, gate codes or alarm keypads
- While you drive

## Add it to the visit
- Wait until the video is in your phone's photos
- Another person's voice is on it? Delete it and record again
- On Complete service, tap Video and pick it
- Read the note and check the pictures
- Add what the video cannot show under "What did you do?"
- Not + Clip. That one is for social media

## After the visit
- Delete the video from your phone and the Meta AI app
- Do not post, send or keep it
`.trim();

const filmVisitGuide = () => ({
  id: 'film-a-visit', title: 'Filming a visit', category: 'General', summary: null, tags: ['video', 'glasses', 'photos'], updatedAt: null, content: CONTENT,
});

module.exports = { filmVisitGuide };
