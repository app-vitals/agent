# Duplication patrol

Open items, highest priority first.

- **Error message from a caught value** — many files turn an `unknown` error into a string with the same inline `instanceof Error` ternary, and a few declare their own helper for it (`admin/src/`, `runtime/`, `chat/src/`, `scripts/`, `lib/`)
  - Proposed shape: one `errorMessage(err: unknown): string` helper in `lib/`, imported by every call site.
