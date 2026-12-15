import { describe, expect, it } from 'vitest';
import { seedDefinitionHeaderSchema } from './seed';

describe('seed definition header', () => {
  it('accepts deep dive metadata and rejects an unsupported version', () => {
    const header = {
      schema_version: '3.0', definition_version: '1.0.0',
      engine_version: 'career-assessment-v1', is_demo: true,
    };
    expect(seedDefinitionHeaderSchema.safeParse(header).success).toBe(true);
    expect(seedDefinitionHeaderSchema.safeParse({ ...header, schema_version: '4.0' }).success).toBe(false);
  });
});
