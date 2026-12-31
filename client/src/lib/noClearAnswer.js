// True when a save may have gone through anyway: no answer came back, or the server failed while answering.
// A 4xx is a clear no.
export const noClearAnswer = (err) => !err?.status || err.status >= 500;
