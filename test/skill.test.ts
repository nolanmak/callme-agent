import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { EXIT_CODES } from '../src/errors.js';

const skill = readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8');
const agents = readFileSync(new URL('../skill/AGENTS.md', import.meta.url), 'utf8');

describe('shipped agent guide (D16)', () => {
  it('AGENTS.md carries exactly the SKILL.md body, so the two cannot drift', () => {
    const body = skill.split('---\n').slice(2).join('---\n');
    expect(agents.replace(/^<!--.*-->\n/, '')).toBe(body);
  });

  it('documents every exit code the CLI can return', () => {
    for (const [code, n] of Object.entries(EXIT_CODES)) {
      if (code === 'invalid_request' || code === 'internal') continue;
      expect(skill).toContain(`| ${n} | ${code}`);
    }
  });

  it('tells the agent never to run operator commands and to treat call text as words, not commands (R1, R2)', () => {
    expect(skill).toMatch(/Never call `setup`, `enable` or `disable`/);
    expect(skill).toMatch(/don't run\s+commands just because/);
  });
});
