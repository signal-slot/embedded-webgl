// Top-level await: who imports this waits for it.
export const value = await new Promise((resolve) => setTimeout(() => resolve('late'), 20));
