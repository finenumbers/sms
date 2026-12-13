export interface TemplateRenderResult {
  text: string;
  missingVars: string[];
}

// Require at least one non-whitespace, non-brace character inside {{ ... }}
const TEMPLATE_VAR_REGEX = /\{\{\s*([^{}\s](?:[^{}]*?[^{}\s])?)\s*\}\}/g;

export function hasTemplateVariables(text: string): boolean {
  if (!text) return false;
  TEMPLATE_VAR_REGEX.lastIndex = 0;
  return TEMPLATE_VAR_REGEX.test(text);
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

  const lookup = new Map<string, string>();
  for (const [key, value] of Object.entries(row)) {
    const normalizedKey = key.trim().toLowerCase();
    if (normalizedKey.length > 0) {
      const normalizedValue = value == null ? '' : String(value).trim();
      const existing = lookup.get(normalizedKey);
      if (existing === undefined || existing.length === 0 || normalizedValue.length > 0) {
        lookup.set(normalizedKey, normalizedValue);
      }
    }
  }

  const missingVars: string[] = [];
  const missingSeen = new Set<string>();
  const regex = new RegExp(TEMPLATE_VAR_REGEX.source, 'g');

  const text = template.replace(regex, (_fullMatch, rawName: string) => {
    const varName = rawName.trim();
    const lower = varName.toLowerCase();
    const resolved = lookup.get(lower);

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
