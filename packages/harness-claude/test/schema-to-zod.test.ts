import { FOREMAN_TOOLS } from '@glass-factory/runtime';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { jsonSchemaToZod } from '../src/index.ts';

describe('jsonSchemaToZod', () => {
  it('jsonSchemaToZod covers every FOREMAN_TOOLS input schema', () => {
    for (const t of FOREMAN_TOOLS) {
      const shape = jsonSchemaToZod(t.inputSchema);
      const props = t.inputSchema.properties as Record<string, unknown>;
      expect(Object.keys(shape).sort(), t.name).toEqual(Object.keys(props).sort());
      // The schema the model is shown keeps every field, its type and its description.
      const json = z.toJSONSchema(z.object(shape)) as { properties: Record<string, { type?: string; description?: string }>; required?: string[] };
      for (const [k, p] of Object.entries(props) as Array<[string, { type: string; description: string }]>) {
        expect(json.properties[k]?.type, `${t.name}.${k}`).toBe(p.type);
        expect(json.properties[k]?.description, `${t.name}.${k}`).toBe(p.description);
      }
      expect([...(json.required ?? [])].sort(), t.name).toEqual([...(t.inputSchema.required as string[])].sort());
    }
  });

  it('checks what the schema checks: required fields, minLength, integer minimum and nested verdict objects', () => {
    const transition = z.object(jsonSchemaToZod(FOREMAN_TOOLS.find((t) => t.name === 'transition')!.inputSchema));
    const ok = { stage: 'build', verdicts: [{ edge: 0, holds: true, reason: 'tests pass' }], choice: 0, reason: 'done' };
    expect(transition.safeParse(ok).success).toBe(true);
    expect(transition.safeParse({ ...ok, reason: '' }).success).toBe(false);
    expect(transition.safeParse({ ...ok, choice: -1 }).success).toBe(false);
    expect(transition.safeParse({ ...ok, choice: 0.5 }).success).toBe(false);
    expect(transition.safeParse({ ...ok, verdicts: [{ edge: 0, holds: true }] }).success).toBe(false);
    expect(transition.safeParse({ ...ok, verdicts: [{ edge: 0, holds: true, reason: 'r', extra: 1 }] }).success).toBe(false);
    const { stage: _s, ...noStage } = ok;
    expect(transition.safeParse(noStage).success).toBe(false);
  });

  it('covers string, number, boolean, enum, arrays of those and optional fields', () => {
    const shape = jsonSchemaToZod({
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A name.' },
        size: { type: 'number', maximum: 10 },
        flag: { type: 'boolean' },
        mode: { enum: ['fast', 'slow'] },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
      },
      required: ['name'],
    });
    const s = z.object(shape);
    expect(s.safeParse({ name: 'x' }).success).toBe(true);
    expect(s.safeParse({ name: 'x', size: 3.5, flag: true, mode: 'slow', tags: ['a'] }).success).toBe(true);
    expect(s.safeParse({ name: 'x', size: 11 }).success).toBe(false);
    expect(s.safeParse({ name: 'x', mode: 'other' }).success).toBe(false);
    expect(s.safeParse({ name: 'x', tags: [] }).success).toBe(false);
    expect(s.safeParse({}).success).toBe(false);
  });

  it('throws schema.unsupported on oneOf', () => {
    expect(() => jsonSchemaToZod({ type: 'object', properties: { a: { oneOf: [{ type: 'string' }, { type: 'number' }] } } })).toThrow(/^schema\.unsupported/);
  });

  it('throws schema.unsupported on anything else outside the subset', () => {
    for (const s of [
      { type: 'string' },
      { type: 'object', properties: { a: { $ref: '#/x' } } },
      { type: 'object', properties: { a: { type: 'string', pattern: '^x' } } },
      { type: 'object', properties: { a: { type: 'null' } } },
      { type: 'object', properties: { a: { type: ['string', 'null'] } } },
      { type: 'object', properties: { a: { type: 'string' } }, required: ['b'] },
      { type: 'object', properties: { a: { enum: [1, { x: 1 }] } } },
    ]) {
      expect(() => jsonSchemaToZod(s), JSON.stringify(s)).toThrow(/^schema\.unsupported/);
    }
  });
});
