import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROVINCES } from './provinces';
import { SUBJECTS } from './subjects';

const catalog = (name: string) =>
  JSON.parse(readFileSync(resolve(__dirname, '../../../../../../contracts/catalogs', name), 'utf8'));

describe('catalog modules match contracts/catalogs', () => {
  it('provinces', () => {
    const json = catalog('provinces.vn-2025.json').provinces as Array<{ code: string; name: string; aliases: string[] }>;
    expect(PROVINCES).toHaveLength(34);
    expect(PROVINCES).toEqual(json.map(({ code, name, aliases }) => ({ code, name, aliases })));
  });

  it('subjects', () => {
    const json = catalog('subjects.v1.json').subjects as Array<{ code: string; name_vi: string }>;
    expect(SUBJECTS).toEqual(json.map(({ code, name_vi }) => ({ code, name: name_vi })));
  });
});
