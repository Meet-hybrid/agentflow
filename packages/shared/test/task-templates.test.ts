import { describe, expect, it } from "vitest";
import {
  MAX_TEMPLATE_VARIABLES,
  substituteTaskTemplate,
  taskTemplateVariableNames,
} from "../src/task-templates.ts";

describe("task template variables", () => {
  it("finds sorted placeholders in nested string values and substitutes them", () => {
    const template = {
      title: "Sales for {{region}}",
      spec: { csv: "region,amount\n{{region}},{{amount}}\n", decimals: 2 },
    };
    expect(taskTemplateVariableNames(template)).toEqual(["amount", "region"]);
    expect(substituteTaskTemplate(template, { region: "eu", amount: "$&" })).toEqual({
      title: "Sales for eu",
      spec: { csv: "region,amount\neu,$&\n", decimals: 2 },
    });
  });

  it("rejects malformed, missing, and unknown placeholders", () => {
    expect(() => taskTemplateVariableNames("Hello {{bad-name}}")).toThrow(
      "template variables must use the form {{name}}",
    );
    expect(() => taskTemplateVariableNames("Hello {{name}}}}")).toThrow(
      "template variables must use the form {{name}}",
    );
    expect(() => substituteTaskTemplate("Hello {{name}}", {})).toThrow(
      "missing template variables: name",
    );
    expect(() => substituteTaskTemplate("Hello {{name}}", { name: "Ada", extra: "x" })).toThrow(
      "unknown template variables: extra",
    );
    expect(() =>
      taskTemplateVariableNames(
        Array.from({ length: MAX_TEMPLATE_VARIABLES + 1 }, (_, i) => `{{v${i}}}`),
      ),
    ).toThrow(`templates support at most ${MAX_TEMPLATE_VARIABLES} variables`);
  });
});
