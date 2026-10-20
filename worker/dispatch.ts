/** A shutdown fence around the async claim -> submit boundary. */
export function createDispatcher<T>(
  claim: (capacity: number) => Promise<T[]>, submit: (items: T[]) => void,
  release: (items: T[]) => Promise<void>,
) {
  let accepting = true;
  let inFlight: Promise<void> | null = null;
  return {
    async run(capacity: number): Promise<void> {
      if (!accepting || inFlight || capacity <= 0) return;
      inFlight = (async () => {
        const items = await claim(capacity);
        if (!accepting) await release(items);
        else if (items.length) submit(items);
      })();
      try { await inFlight; } finally { inFlight = null; }
    },
    async stop(): Promise<void> {
      accepting = false;
      await inFlight;
    },
  };
}
