/**
 * Resolves with the reason when the signal aborts. The declarations of the package must not name AbortSignal,
 * because this type is not a part of the language. A promise is.
 */
export function reasonOf(signal: AbortSignal): Promise<Error> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(signal.reason as Error);
    else signal.addEventListener("abort", () => resolve(signal.reason as Error), { once: true });
  });
}
