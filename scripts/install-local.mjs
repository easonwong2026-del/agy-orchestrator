import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { capabilities } from './doctor.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const target = process.argv[2] ?? join(homedir(), '.gemini', 'config', 'plugins', 'agy-orchestrator');
const data = process.env.AGY_ORCHESTRATOR_DATA_DIR ?? join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-orchestrator');
if (process.argv.length > 3 || !isAbsolute(target) || !isAbsolute(data)) {
  throw new Error('使用绝对路径指定安装目录和数据目录。');
}

const manifest = JSON.parse(readFileSync(join(source, 'plugin.json'), 'utf8'));
const codex = capabilities().codex;
if (!codex.path || !codex.execParameters) throw new Error('没有找到支持非交互执行的 Codex CLI。');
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
  for (const name of ['plugin.json', 'mcp_config.json', 'scripts', 'skills', 'rules', 'ui', 'README.md', 'INSTALL.md']) {
    cpSync(join(source, name), join(stage, name), { recursive: true });
  }
  const configPath = join(stage, 'mcp_config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const server = config.mcpServers['agy-orchestrator'];
  server.command = process.execPath;
  server.env = { ...server.env, AGY_CODEX_PATH: codex.path, AGY_ORCHESTRATOR_DATA_DIR: realpathSync(data) };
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

console.log(JSON.stringify({ version: manifest.version, plugin: target, dataDirectory: realpathSync(data), codex: codex.path }, null, 2));
