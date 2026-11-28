export function dataDirectory() {
  return process.env.PLUGIN_DATA || process.env.AGY_ORCHESTRATOR_DATA_DIR || null;
}
