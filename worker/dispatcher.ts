/** A shutdown fence around the async claim -> submit boundary. */
export function createDispatcher<T>(
  claim: (capacity: number) => Promise<T[]>, submit: (items: T[]) => void,
  release: (items: T[]) => Promise<void>,
) {
  let accepting = true;
  let inFlight: Promise<void> | null = null;
  return {
    async run(capacity: number): Promise<number> {
      if (!accepting || inFlight || capacity <= 0) return 0;
      let count = 0;
      inFlight = (async () => {
        const items = await claim(capacity);
        if (!accepting) await release(items);
        else if (items.length) {
          count = items.length;
          submit(items);
        }
      })();
      try { await inFlight; return count; } finally { inFlight = null; }
    },
    async stop(): Promise<void> {
      accepting = false;
      await inFlight;
    },
  };
}

/** 合并同一批完成信号，领取尚未返回时的唤醒也不会丢失。 */
export function createPollSignal() {
  let pending = false;
  let resume: (() => void) | undefined;
  return {
    wake() {
      if (resume) resume();
      else pending = true;
    },
    async wait(ms: number) {
      if (pending) {
        pending = false;
        return;
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          resume = undefined;
          resolve();
        };
        const timer = setTimeout(done, ms);
        resume = done;
      });
    },
  };
}
