// Temporary experiment (removed before the merge): when does a folder watch on this system start to report?
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lines = [`${process.platform} ${os.release()} node ${process.version}`];
for (const recursive of [true, false]) {
  for (const wait of [0, 150, 500, 1500]) {
    for (const settle of [0, 1000]) {
      const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')));
      await sleep(settle);
      const t0 = Date.now();
      const seen = [];
      const w = fs.watch(dir, { recursive }, (e, n) => seen.push(`${e}:${n}@${Date.now() - t0}`));
      w.on('error', (e) => seen.push(`error ${e.message}`));
      await sleep(wait);
      const acted = Date.now() - t0;
      fs.mkdirSync(path.join(dir, 'one'));
      await sleep(4000);
      const second = Date.now() - t0;
      fs.writeFileSync(path.join(dir, 'two.json'), '{}');
      await sleep(2000);
      w.close();
      lines.push(`recursive=${recursive} settle=${settle} act@${acted} second@${second} -> ${seen.join(' ') || 'nothing'}`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
console.log(lines.join('\n'));
console.log(`::notice title=Watch probe::${lines.join('%0A')}`);
