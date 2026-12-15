import { AsyncLocalStorage } from 'async_hooks';

/**
 * Hand-rolled (product-specific): a dozen lines of in-process counting. The
 * packages for this (p-limit, async-sema) are ESM-only or add nothing the
 * reentrancy below would not still need on top.
 *
 * A counting semaphore for work that holds a whole picture in memory: a link
 * import's download, sharp's decode, the JPEG Instagram gets, a stored R2
 * picture read in full. Each can hold up to 100 MB, so a burst of requests
 * must queue instead of stacking buffers until the container is killed.
 *
 * Reentrant: work already holding a slot (a download that then calls sharp)
 * runs its inner slotted calls directly, so nesting never deadlocks.
 */
export class WorkSlots {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly holder = new AsyncLocalStorage<WorkSlots>();

  constructor(readonly max: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.holder.getStore() === this) return work();
    await this.acquire();
    try {
      return await this.holder.run(this, work);
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    // The slot passes straight to the next in line on release.
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }
}

/** At most two pictures in memory at once, per process (web and worker each). */
export const IMAGE_WORK_SLOTS = 2;

export const imageWork = new WorkSlots(IMAGE_WORK_SLOTS);
