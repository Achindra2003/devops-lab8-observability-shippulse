// Syntax-check every JavaScript file with `node --check` (zero-dependency lint gate).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const roots = ['server.js', 'metrics.js', 'loadgen.js', 'alert-sink.js', 'public', 'scripts', 'tests'];
const files = [];
const walk = (p) => fs.statSync(p).isDirectory()
  ? fs.readdirSync(p).forEach((f) => walk(path.join(p, f)))
  : /\.m?js$/.test(p) && files.push(p);
roots.filter(fs.existsSync).forEach(walk);

let failed = 0;
for (const f of files) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
  catch (e) { failed++; console.error(`FAIL ${f}\n${e.stderr}`); }
}
console.log(`lint: ${files.length - failed}/${files.length} files OK`);
process.exit(failed ? 1 : 0);
