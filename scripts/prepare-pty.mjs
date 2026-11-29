import { chmodSync, existsSync } from 'node:fs';

// The node-pty npm archive strips the execute bit from the macOS spawn helper.
for (const arch of ['arm64', 'x64']) {
  const helper = new URL(`../node_modules/node-pty/prebuilds/darwin-${arch}/spawn-helper`, import.meta.url);
  if (existsSync(helper)) chmodSync(helper, 0o755);
}
