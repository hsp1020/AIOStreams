/** Wait only for the configured foreground budget; let background cache fill finish. */
export async function withinBudget(work: Promise<void>, ms: number): Promise<boolean> {
  if (ms <= 0) {
    void work.catch(() => undefined);
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

