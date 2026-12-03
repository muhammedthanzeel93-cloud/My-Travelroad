/**
 * My Travelroad — Shared Bounded Timeout Primitive
 * Executes an async operation with an explicit millisecond cap, timer cleanup,
 * synchronous throw conversion, and post-timeout rejection suppression.
 */

/**
 * Races an async operation against a bounded timeout, cleaning up its timer cleanly
 * and neutralizing late rejections after timeout expiry so Node never emits unhandledRejection.
 */
export async function raceWithTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  createTimeoutError: () => Error
): Promise<T> {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `CONFIGURATION ERROR: Timeout duration must be a finite positive number, received ${String(timeoutMs)}.`
    );
  }

  let operationPromise: Promise<T>;
  try {
    operationPromise = Promise.resolve(operation());
  } catch (syncError) {
    operationPromise = Promise.reject(syncError);
  }
  // Attach no-op catch handler before racing so late rejections after timeout expiry never go unhandled.
  operationPromise.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(createTimeoutError());
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([operationPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
