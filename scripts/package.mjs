import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url))).version;
const filename = `agy-orchestrator-${version}.tar.gz`;
const archive = new URL(`../dist/${filename}`, import.meta.url);
mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
execFileSync('tar', ['-czf', fileURLToPath(archive), 'plugin.json', 'mcp_config.json', 'rules', 'skills', 'scripts', 'ui', 'README.md', 'INSTALL.md'], {
  cwd: root, env: { ...process.env, COPYFILE_DISABLE: '1' },
});
const checksum = createHash('sha256').update(readFileSync(archive)).digest('hex');
writeFileSync(new URL(`${archive.href}.sha256`), `${checksum}  ${filename}\n`);
console.log(`dist/${filename}`);
