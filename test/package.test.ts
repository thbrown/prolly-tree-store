import { describe, test, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const { name, exports } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));

describe('package exports', () => {
  // Node can require ES modules, but only finds them if "exports" doesn't limit them to "import"
  test.each(Object.keys(exports))('%s can be found by require', entry => {
    const specifier = name + entry.slice(1);
    const resolved = createRequire(import.meta.url).resolve(specifier);
    expect(resolved.endsWith(exports[entry].default.slice(1))).toBe(true);
  });
});
