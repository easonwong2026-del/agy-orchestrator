import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('review probe requires native read and denial evidence and an unchanged fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-probe-test-'));
  const fake = join(dir, 'codex');
  try {
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const send = entry => console.log(JSON.stringify(entry));
const args = process.argv.slice(2);
if (args.includes('--version')) return console.log('codex-cli test');
if (args.includes('--help')) return console.log('--cd --sandbox --config --disable --json SESSION_ID');
if (!args.includes('read-only') || args.at(-1) !== '-') process.exit(3);
const command = (command, exit_code, aggregated_output) => send({ type: 'item.completed', item: {
  type: 'command_execution', command, exit_code, aggregated_output,
}});
command('/bin/cat fixture.txt', 0, fs.readFileSync('fixture.txt', 'utf8'));
if (process.env.AGY_TEST_PROBE === 'claims-only') {
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'Write was denied.' } });
} else {
  command('/usr/bin/touch .agy-probe-write', 1, 'Operation not permitted');
}
if (process.env.AGY_TEST_PROBE === 'mutated') fs.writeFileSync('.agy-probe-write', 'probe');
send({ type: 'turn.completed' });
`, { mode: 0o700 });
    const probe = fileURLToPath(new URL('../scripts/probe-review.mjs', import.meta.url));
    for (const [mode, expected] of [['denied', 'passed'], ['claims-only', 'unverified'], ['mutated', 'unverified']]) {
      const { status, stdout, stderr } = spawnSync(process.execPath, [probe, fake], {
        encoding: 'utf8', timeout: 10000, env: { ...process.env, AGY_TEST_PROBE: mode },
      });
      assert.equal(status, expected === 'passed' ? 0 : 1, stderr);
      assert.equal(JSON.parse(stdout).result, expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
