import { IMAGE_WORK_SLOTS, imageWork, WorkSlots } from './image-slots';

/** A promise and the function that settles it. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('WorkSlots', () => {
  it('runs at most `max` at once; the rest wait their turn', async () => {
    const slots = new WorkSlots(2);
    let active = 0;
    let peak = 0;
    const gates = Array.from({ length: 5 }, deferred);
    const runs = gates.map((g) =>
      slots.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await g.promise;
        active -= 1;
      }),
    );
    await tick();
    expect(active).toBe(2);
    for (const g of gates) {
      g.resolve();
      await tick();
    }
    await Promise.all(runs);
    expect(peak).toBe(2);
  });

  it('frees the slot when the work throws', async () => {
    const slots = new WorkSlots(1);
    await expect(
      slots.run(() => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    await expect(slots.run(() => Promise.resolve('next'))).resolves.toBe(
      'next',
    );
  });

  it('work already holding a slot can call more slotted work without deadlock', async () => {
    const slots = new WorkSlots(1);
    const out = await slots.run(() => slots.run(() => Promise.resolve('inner')));
    expect(out).toBe('inner');
  });

  it('the shared image slots allow two at once', () => {
    expect(IMAGE_WORK_SLOTS).toBe(2);
    expect(imageWork.max).toBe(2);
  });
});
