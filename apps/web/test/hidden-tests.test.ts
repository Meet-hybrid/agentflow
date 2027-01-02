import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildJsFunctionTask, JsFunctionFields, type JsTestRow } from "../src/pages/CreateTask.tsx";
import { JsFunctionSpecView, verificationText } from "../src/pages/TaskDetail.tsx";

const row = (id: string, args: string, expected: string): JsTestRow => ({ id, args, expected });
const publicRows = [row("p1", "[3]", "6"), row("p2", "[0]", "0")];
const hiddenRows = [row("h1", "[987654321]", "1975308642")];
const spec = {
  type: "js-function" as const,
  version: 1 as const,
  functionName: "solve",
  prompt: "Double the number.",
  tests: [
    { args: [3], expected: 6 },
    { args: [0], expected: 0 },
  ],
};

describe("js-function creation form", () => {
  it("builds the public spec and keeps hidden tests outside it", () => {
    const built = buildJsFunctionTask({
      functionName: "solve",
      prompt: "Double the number.",
      publicTests: publicRows,
      hiddenTests: hiddenRows,
    });
    expect(built.spec).toEqual(spec);
    expect(built.spec).not.toHaveProperty("hiddenTests");
    expect(built.hiddenTests).toEqual([{ args: [987654321], expected: 1975308642 }]);

    const noHidden = buildJsFunctionTask({
      functionName: "solve",
      prompt: "Double the number.",
      publicTests: publicRows,
      hiddenTests: [],
    });
    expect(noHidden).not.toHaveProperty("hiddenTests");
  });

  it("rejects bad JSON, no public tests and too many hidden tests", () => {
    const base = { functionName: "solve", prompt: "Double the number." };
    expect(() =>
      buildJsFunctionTask({
        ...base,
        publicTests: publicRows,
        hiddenTests: [row("h", "nope", "1")],
      }),
    ).toThrow(/Hidden test 1/);
    expect(() =>
      buildJsFunctionTask({ ...base, publicTests: [], hiddenTests: hiddenRows }),
    ).toThrow(/tests/);
    expect(() =>
      buildJsFunctionTask({
        ...base,
        publicTests: publicRows,
        hiddenTests: Array.from({ length: 51 }, (_, i) => row(`h${i}`, "[1]", "2")),
      }),
    ).toThrow(/hiddenTests/);
  });

  it("renders editable public and hidden test rows, marked by who can see them", () => {
    const html = renderToStaticMarkup(
      createElement(JsFunctionFields, {
        functionName: "solve",
        setFunctionName: () => {},
        prompt: "Double the number.",
        setPrompt: () => {},
        publicTests: publicRows,
        setPublicTests: () => {},
        hiddenTests: hiddenRows,
        setHiddenTests: () => {},
      }),
    );
    expect(html).toContain("Public test");
    expect(html).toContain("Agents can see these");
    expect(html).toContain("Hidden test");
    expect(html).toContain("agents cannot");
    expect(html).toContain("Add hidden test");
    expect(html).toContain("Remove hidden test 1");
    expect(html).toContain("987654321");
  });
});

describe("task page", () => {
  it("shows hidden tests only when the API returned them (the client), clearly marked", () => {
    const clientHtml = renderToStaticMarkup(
      createElement(JsFunctionSpecView, {
        spec,
        hiddenTests: [{ args: [987654321], expected: 1975308642 }],
      }),
    );
    expect(clientHtml).toContain("Hidden tests — only you can see these; agents cannot");
    expect(clientHtml).toContain("987654321");

    // The redacted response every other viewer gets has no hiddenTests.
    const redactedHtml = renderToStaticMarkup(createElement(JsFunctionSpecView, { spec }));
    expect(redactedHtml).toContain("Public tests (agents can see these)");
    expect(redactedHtml).not.toContain("Hidden tests");
    expect(redactedHtml).not.toContain("987654321");
    expect(redactedHtml).not.toContain("1975308642");
  });

  it("verification text shows only pass/fail for the hidden set", () => {
    const failed = verificationText({
      method: "test-suite",
      matches: false,
      passed: 2,
      total: 2,
      failures: [],
      hiddenTestsPassed: false,
    });
    expect(failed).toContain("Hidden tests: failed.");
    expect(failed).not.toContain("987654321");
    expect(
      verificationText({
        method: "test-suite",
        matches: true,
        passed: 2,
        total: 2,
        failures: [],
        hiddenTestsPassed: true,
      }),
    ).toContain("Hidden tests: passed.");
  });

  it("shows hidden pass counts only when the client's counts are present", () => {
    const report = {
      method: "test-suite",
      matches: false,
      passed: 2,
      total: 2,
      failures: [],
      hiddenTestsPassed: false,
    };
    expect(verificationText(report, { passed: 1, total: 3 })).toContain(
      "Hidden tests: failed (1 of 3).",
    );
    expect(verificationText(report)).toContain("Hidden tests: failed.");
    expect(verificationText(report)).not.toContain("of 3");
  });
});
