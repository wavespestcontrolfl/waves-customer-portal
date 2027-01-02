'use strict';

/**
 * Jest's Node environment, with one thing added: a timer a file left running stops when the file is over, if the code
 * marked it as one nothing waits for (`unref`).
 *
 * Jest does not stop them. A receipt's second look (2 minutes) or a call's start limit (15 seconds) went off in the same
 * worker while a later file ran, loaded code for a file that was gone, and Jest reported "torn down" with every test green.
 * In a run with one process that fails the job. The screen tests already stop theirs (client/src/test-setup.js).
 * The other timers stay: one of them closes a database pool's idle connections, and without it the run never ends.
 * It happens here and not in an afterAll: a file's own clean-up (closing its database) still needs its timers.
 */
const { TestEnvironment } = require('jest-environment-node');

class StopsTimersEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    this.startedTimers = new Set();
    for (const name of ['setTimeout', 'setInterval']) {
      const start = this.global[name];
      const remembered = (...args) => {
        const timer = start(...args);
        this.startedTimers.add(timer);
        return timer;
      };
      // util.promisify(setTimeout) reads its own version from a symbol on the function.
      Object.defineProperties(remembered, Object.getOwnPropertyDescriptors(start));
      this.global[name] = remembered;
    }
  }

  async teardown() {
    this.startedTimers.forEach((timer) => { if (!timer.hasRef()) clearTimeout(timer); });
    this.startedTimers.clear();
    await super.teardown();
  }
}

module.exports = StopsTimersEnvironment;
