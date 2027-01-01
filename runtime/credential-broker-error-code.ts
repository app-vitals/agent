/**
 * runtime/credential-broker-error-code.ts
 *
 * The one thing the broker keeps of a caught error: its code, else its name,
 * so transient causes of a 502 can be told apart. The message and stack are
 * never read, as they may echo the request (and so a credential).
 */

/** A short token: the only shape of error code audited or reported. */
export const ERROR_CODE_PATTERN: RegExp = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The redacted string `code` of `err`, else its `name`, whichever is first a
 * short token; undefined when neither is. Never throws.
 */
export function safeErrorCode(
  err: unknown,
  redact: (s: string) => string,
): string | undefined {
  for (const key of ["code", "name"] as const) {
    try {
      const value = (err as Partial<Record<typeof key, unknown>>)[key];
      if (typeof value !== "string") continue;
      // A redacted value holds brackets, so it fails the pattern.
      const safe = redact(value);
      if (ERROR_CODE_PATTERN.test(safe)) return safe;
    } catch {
      // A null or hostile thrown value has no usable property.
    }
  }
  return undefined;
}
