export interface TemplateRenderResult {
  text: string;
  missingVars: string[];
}

// Allow single braces inside column names (e.g. {{price {rub}}}) while rejecting nested {{ or }}
const TEMPLATE_VAR_REGEX = /\{\{\s*((?:[^{}]|\{[^{}]*\}|\{(?!\{)|\}(?!\}))+?)\s*\}\}/g;

export function hasTemplateVariables(text: string): boolean {
  if (!text) return false;
  return extractTemplateVariables(text).length > 0;
}

export function extractTemplateVariables(template: string): string[] {
  if (!template) return [];

  const vars: string[] = [];
  const seenLower = new Set<string>();
  const regex = new RegExp(TEMPLATE_VAR_REGEX.source, 'g');
  let match: RegExpExecArray | null;

  while ((match = regex.exec(template)) !== null) {
    const varName = match[1].trim();
    if (varName.length === 0) continue;
    const lower = varName.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      vars.push(varName);
    }
  }

  return vars;
}

export function renderTemplate(
  template: string,
  row: Record<string, string>,
): TemplateRenderResult {
  if (!template) {
    return { text: '', missingVars: [] };
  }

  const exactLookup = new Map<string, string>();
  const lowerLookup = new Map<string, string>();
  for (const [key, value] of Object.entries(row)) {
    const trimmedKey = key.trim();
    const normalizedKey = trimmedKey.toLowerCase();
    if (normalizedKey.length > 0) {
      const normalizedValue = value == null ? '' : String(value).trim();
      const existingExact = exactLookup.get(trimmedKey);
      if (
        existingExact === undefined ||
        existingExact.length === 0 ||
        normalizedValue.length > 0
      ) {
        exactLookup.set(trimmedKey, normalizedValue);
      }
      const existingLower = lowerLookup.get(normalizedKey);
      if (
        existingLower === undefined ||
        existingLower.length === 0 ||
        normalizedValue.length > 0
      ) {
        lowerLookup.set(normalizedKey, normalizedValue);
      }
    }
  }

  const missingVars: string[] = [];
  const missingSeen = new Set<string>();
  const regex = new RegExp(TEMPLATE_VAR_REGEX.source, 'g');

  const text = template.replace(regex, (fullMatch, rawName: string) => {
    const varName = rawName.trim();
    if (varName.length === 0) {
      return fullMatch;
    }
    const lower = varName.toLowerCase();
    const exactResolved = exactLookup.get(varName);
    const resolved =
      exactResolved !== undefined && exactResolved.length > 0
        ? exactResolved
        : lowerLookup.get(lower);

    if (resolved !== undefined && resolved.length > 0) {
      return resolved;
    }

    if (!missingSeen.has(lower)) {
      missingSeen.add(lower);
      missingVars.push(varName);
    }
    return '';
  });

  return { text, missingVars };
}
