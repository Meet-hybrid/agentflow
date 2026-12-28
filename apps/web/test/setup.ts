import "@testing-library/jest-dom/vitest";
// vitest-axe@0.1.0's extend-expect.js is an empty file, but its
// extend-expect.d.ts contains the Vi.Assertion type augmentation we need.
// Import it for the side-effect types only.
import "vitest-axe/extend-expect";
import { expect } from "vitest";
// The root matchers.d.ts uses `export type *` (types only), so we import
// the runtime function from the dist entry which exports it as a value.
import { toHaveNoViolations } from "vitest-axe/dist/matchers";

expect.extend({ toHaveNoViolations });
