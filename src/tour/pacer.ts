/** Long enough to be worth the pause, short enough for smooth scrolling on a phone. */
const WORK_MS = 8;

/** Splits long work on the main thread: `rest` lets the page answer once enough time has passed. */
export class Pacer {
  private since = performance.now();
  private queue = Promise.resolve();

  /** Jobs that rest at the same time go on one by one, with a pause for the page between them. */
  async rest(): Promise<void> {
    if (performance.now() - this.since < WORK_MS) return;
    this.queue = this.queue.then(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await this.queue;
    this.since = performance.now();
  }
}
