import type {
  FieldScalar,
  FieldVisibilityRule,
  ToolFieldSchema,
  ToolParamValues,
  ToolPreset,
} from '@imprimeai/tool-protocol';

function isTruthy(value: unknown): boolean {
  // Mesma semântica do `Boolean(v.x)` usado nos visibleWhen legados.
  return Boolean(value);
}

/** Avaliador puro de FieldVisibilityRule (mesma implementação no Host e no Worker). */
export function evaluateVisibility(rule: FieldVisibilityRule, values: ToolParamValues): boolean {
  switch (rule.op) {
    case 'eq':
      return values[rule.field] === rule.value;
    case 'neq':
      return values[rule.field] !== rule.value;
    case 'in':
      return rule.values.includes(values[rule.field] as FieldScalar);
    case 'truthy':
      return isTruthy(values[rule.field]);
    case 'all':
      return rule.rules.every((r) => evaluateVisibility(r, values));
    case 'any':
      return rule.rules.some((r) => evaluateVisibility(r, values));
  }
}

export function isFieldVisible(field: ToolFieldSchema, values: ToolParamValues): boolean {
  return field.visibleWhen ? evaluateVisibility(field.visibleWhen, values) : true;
}

/** Valores padrão do schema. */
export function defaultValuesFor(schema: readonly ToolFieldSchema[]): ToolParamValues {
  const values: ToolParamValues = {};
  for (const field of schema) values[field.key] = field.defaultValue;
  return values;
}

/** Valores padrão sobrepostos pelo preset (chaves desconhecidas são ignoradas). */
export function applyPreset(
  schema: readonly ToolFieldSchema[],
  preset: ToolPreset | undefined,
): ToolParamValues {
  const values = defaultValuesFor(schema);
  if (!preset) return values;
  for (const [key, value] of Object.entries(preset.values)) {
    if (key in values) values[key] = value;
  }
  return values;
}
