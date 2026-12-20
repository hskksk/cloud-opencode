export interface RuntimeClock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export const systemClock: RuntimeClock = {
  now: () => new Date(),
  sleep: (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
};
