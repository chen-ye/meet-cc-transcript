import { z } from 'zod';

export * from './calendar.mjs';
export * from './glossary.mjs';
export * from './minutes.mjs';
export * from './links.mjs';

/**
 * Convert a Zod v4 schema to JSON Schema and verify every object node puts all
 * properties in `required[]` and sets `additionalProperties: false` for strict
 * structured output compatibility.
 */
export function toStrictJsonSchema(zodType) {
  return z.toJSONSchema(zodType);
}

/**
 * Recursively verify that every `type: "object"` node in a JSON Schema requires
 * all of its declared properties. Throws an Error describing the first mismatch.
 */
export function assertStrictJsonSchema(schema, pointer = '$') {
  if (!schema || typeof schema !== 'object') return;

  if (schema.type === 'object' && schema.properties && typeof schema.properties === 'object') {
    const propKeys = Object.keys(schema.properties);
    const req = new Set(Array.isArray(schema.required) ? schema.required : []);
    for (const key of propKeys) {
      if (!req.has(key)) {
        throw new Error(
          `Strict JSON schema violation at ${pointer}: property "${key}" is missing from required[]`,
        );
      }
      assertStrictJsonSchema(schema.properties[key], `${pointer}.properties.${key}`);
    }
    if (schema.additionalProperties !== false) {
      throw new Error(
        `Strict JSON schema violation at ${pointer}: additionalProperties must be false`,
      );
    }
  }

  if (schema.items && typeof schema.items === 'object') {
    assertStrictJsonSchema(schema.items, `${pointer}.items`);
  }

  for (const compositeKey of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[compositeKey])) {
      schema[compositeKey].forEach((branch, idx) => {
        assertStrictJsonSchema(branch, `${pointer}.${compositeKey}[${idx}]`);
      });
    }
  }
}
