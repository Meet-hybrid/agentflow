const VARIABLE_PATTERN = /\{\{([A-Za-z][A-Za-z0-9_]{0,63})\}\}/g;
const VARIABLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const MAX_TEMPLATE_VARIABLES = 32;

export function taskTemplateVariableNames(value: unknown): string[] {
  const names = new Set<string>();

  const visit = (item: unknown): void => {
    if (typeof item === "string") {
      for (const match of item.matchAll(VARIABLE_PATTERN)) {
        const name = match[1];
        if (name) names.add(name);
      }
      const textWithoutVariables = item.replace(VARIABLE_PATTERN, "");
      if (textWithoutVariables.includes("{{") || textWithoutVariables.includes("}}")) {
        throw new Error("template variables must use the form {{name}}");
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (item && typeof item === "object") {
      for (const child of Object.values(item)) visit(child);
    }
  };

  visit(value);
  if (names.size > MAX_TEMPLATE_VARIABLES) {
    throw new Error(`templates support at most ${MAX_TEMPLATE_VARIABLES} variables`);
  }
  return [...names].sort();
}

export function substituteTaskTemplate<T>(
  value: T,
  variables: Readonly<Record<string, string>>,
): T {
  const expected = taskTemplateVariableNames(value);
  const provided = Object.keys(variables);
  const missing = expected.filter((name) => !Object.hasOwn(variables, name));
  const extra = provided.filter(
    (name) => !VARIABLE_NAME_PATTERN.test(name) || !expected.includes(name),
  );
  if (missing.length) throw new Error(`missing template variables: ${missing.join(", ")}`);
  if (extra.length) throw new Error(`unknown template variables: ${extra.join(", ")}`);

  const visit = (item: unknown): unknown => {
    if (typeof item === "string") {
      return item.replace(VARIABLE_PATTERN, (_token, name: string) => {
        const replacement = variables[name];
        if (replacement === undefined) throw new Error(`missing template variable: ${name}`);
        return replacement;
      });
    }
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, visit(child)]));
    }
    return item;
  };
  return visit(value) as T;
}
