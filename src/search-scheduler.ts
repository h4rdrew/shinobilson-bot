export class SearchQueueError extends Error {}

/** A single search process shared across guilds, with bounded waiting. */
export class SearchScheduler {
  private active = false;
  private stopped = false;
  private readonly waiting: Array<{
    start: () => void;
    cancel: () => void;
  }> = [];

  constructor(
    private readonly maxPending = 5,
    private readonly maxWaitMs = 60_000,
  ) {}

  get pending(): number {
    return this.waiting.length;
  }

  stop(): void {
    this.stopped = true;
    for (const entry of this.waiting.splice(0)) entry.cancel();
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new SearchQueueError("O bot está sendo encerrado.");
    if (this.active) {
      if (this.waiting.length >= this.maxPending) {
        throw new SearchQueueError("Há muitas buscas em andamento. Tente novamente em instantes.");
      }
      await new Promise<void>((resolve, reject) => {
        const entry = {
          start: () => {
            clearTimeout(timer);
            resolve();
          },
          cancel: () => {
            clearTimeout(timer);
            reject(new SearchQueueError("O bot está sendo encerrado."));
          },
        };
        const timer = setTimeout(() => {
          const index = this.waiting.indexOf(entry);
          if (index !== -1) this.waiting.splice(index, 1);
          reject(new SearchQueueError("A espera pela busca demorou demais. Tente novamente em instantes."));
        }, this.maxWaitMs);
        this.waiting.push(entry);
      });
    } else {
      this.active = true;
    }

    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next.start();
      else this.active = false;
    }
  }
}
