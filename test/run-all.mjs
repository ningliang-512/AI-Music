// 一键跑全部 Node 测试：node test/run-all.mjs
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const dir = path.dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir).filter((f) => /^test-.*\.mjs$/.test(f)).sort();
let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [path.join(dir, f)], { stdio: 'inherit' });
  if (r.status !== 0) { failed++; console.log(`FAIL ${f}`); }
}
console.log(failed ? `${failed}/${files.length} 个测试文件失败` : `全部 ${files.length} 个测试文件通过`);
process.exit(failed ? 1 : 0);
