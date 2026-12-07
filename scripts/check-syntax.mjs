import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const targets = ['worker.js', 'test_prototype.js'];

function collectJs(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJs(full);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) targets.push(full);
  }
}

collectJs('functions');
collectJs('scripts');

let failed = 0;
for (const file of targets) {
  const res = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (res.status !== 0) failed++;
}

if (failed > 0) {
  console.error(`Syntax check failed in ${failed} file(s).`);
  process.exit(1);
}
console.log(`Syntax check passed (${targets.length} files).`);
