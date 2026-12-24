// CI: prints the failures at the end of a mocha run as GitHub annotations, which can be read without a login.
import { existsSync, readFileSync } from 'node:fs';

const file = process.argv[2];
const lines = file && existsSync(file) ? readFileSync(file, 'utf8').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/) : [];
const blocks = [];
let inside = false;
for (const line of lines) {
  if (/^\s*\d+ failing\s*$/.test(line)) inside = true;
  else if (inside && /^\s*\d+\) /.test(line)) blocks.push([line.trim()]);
  // A diff in an assertion starts at the edge too; the lines of VS Code and the test runner after the summary do not belong to it.
  else if (inside && /^(\d+ tests? failed|\[main |Exit code|Extension host)/.test(line)) inside = false;
  else if (inside && blocks.length > 0 && line.trim() !== '') blocks.at(-1).push(line.trim());
}
// GitHub keeps 10 error annotations per step.
const groups = Array.from({ length: Math.min(9, blocks.length) }, () => []);
blocks.forEach((b, i) => groups[i % groups.length].push(b.slice(0, 14).join('\n').slice(0, 900)));
const print = (text) => console.log(`::error title=Integration test::${text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
if (blocks.length === 0 && lines.length > 0) {
  // The run was stopped before mocha wrote its summary: it names each failed test once, while it runs.
  const failed = lines.filter((l) => /^\s+\d+\) \S/.test(l)).map((l) => l.trim());
  if (failed.length > 0) print(`Failed before the run was stopped:\n${failed.join('\n').slice(0, 3000)}`);
  print(`No summary of failed tests in the output. Last lines:\n${lines.slice(-25).join('\n').slice(-3000)}`);
}
for (const g of groups) print(g.join('\n\n'));
