/**
 * Type augmentation for vitest-axe@0.1.0 with vitest v5.
 *
 * vitest-axe augments `namespace Vi { interface Assertion }` (vitest v2 API).
 * vitest v5 uses `declare module "vitest" { interface Assertion }` instead.
 * This file bridges the gap so `expect(results).toHaveNoViolations()` type-checks.
 */
import type { AxeResults } from "axe-core";

declare module "vitest" {
  // R = return type of the assertion chain, T = actual value type
  interface Assertion<R = void, T = unknown> {
    toHaveNoViolations(): R;
  }
  interface AsymmetricMatchersContaining {
    toHaveNoViolations(): void;
  }
}
