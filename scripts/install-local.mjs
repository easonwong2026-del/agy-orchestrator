import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { executable } from './doctor.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const target = process.argv[2] ?? join(homedir(), '.gemini', 'config', 'plugins', 'agy-orchestrator');
const data = process.env.AGY_ORCHESTRATOR_DATA_DIR ?? join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-orchestrator');
if (process.argv.length > 3 || !isAbsolute(target) || !isAbsolute(data)) {
  throw new Error('使用绝对路径指定安装目录和数据目录。');
}

const manifest = JSON.parse(readFileSync(join(source, 'plugin.json'), 'utf8'));
const clis = Object.fromEntries(['codex', 'claude', 'codebuddy'].map(name => [name, executable(name)]));
if (!Object.values(clis).some(Boolean)) throw new Error('请先安装 Codex、Claude Code 或 CodeBuddy。');
if (!existsSync(join(source, 'node_modules', 'node-pty'))) throw new Error('请先在源码目录执行 npm ci。');
const state = join(data, 'orchestrator-v1.sqlite');
if (existsSync(state)) {
  const db = new DatabaseSync(state, { readOnly: true });
  try {
    const active = db.prepare("SELECT 1 FROM tasks WHERE state IN ('preparing','running','stopping','unknown') LIMIT 1").get();
    const integrations = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'integrations'").get();
    if (active || (integrations && db.prepare("SELECT 1 FROM integrations WHERE state = 'applying' LIMIT 1").get())) {
      throw new Error('请先结束该安装的活动任务，再更新插件。');
    }
  } finally { db.close(); }
}

mkdirSync(dirname(target), { recursive: true });
mkdirSync(data, { recursive: true, mode: 0o700 });
const parent = realpathSync(dirname(target));
const stage = mkdtempSync(join(parent, '.agy-install-'));
let backup;
let replaced = false;
let removeBackup = false;
try {
  for (const name of ['plugin.json', 'mcp_config.json', 'scripts', 'skills', 'rules', 'ui', 'node_modules', 'README.md', 'INSTALL.md']) {
    cpSync(join(source, name), join(stage, name), {
      recursive: true,
      filter: path => process.platform === 'win32' || !path.includes('/node-pty/prebuilds/win32-'),
    });
  }
  const configPath = join(stage, 'mcp_config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const server = config.mcpServers['agy-orchestrator'];
  server.command = process.execPath;
  server.env = { ...server.env, AGY_ORCHESTRATOR_DATA_DIR: realpathSync(data) };
  for (const [name, path] of Object.entries(clis)) if (path) server.env[`AGY_${name.toUpperCase()}_PATH`] = path;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(join(stage, '.agy-managed-install.json'), JSON.stringify({ name: manifest.name, version: manifest.version }));
  if (existsSync(target)) {
    const existing = join(target, '.agy-managed-install.json');
    if (!existsSync(existing) || JSON.parse(readFileSync(existing, 'utf8')).name !== manifest.name) {
      throw new Error(`现有插件目录未由此安装命令管理：${target}`);
    }
    backup = mkdtempSync(join(parent, '.agy-old-'));
    renameSync(target, join(backup, 'previous'));
    replaced = true;
  }
  renameSync(stage, target);
  removeBackup = true;
} catch (error) {
  if (replaced && !existsSync(target)) {
    renameSync(join(backup, 'previous'), target);
    removeBackup = true;
  }
  rmSync(stage, { recursive: true, force: true });
  throw error;
} finally {
  if (backup && (removeBackup || !replaced)) rmSync(backup, { recursive: true, force: true });
}

console.log(JSON.stringify({ version: manifest.version, plugin: target, dataDirectory: realpathSync(data), ...clis }, null, 2));
