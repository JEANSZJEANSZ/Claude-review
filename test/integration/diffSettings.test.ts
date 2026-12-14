import * as assert from 'assert';
import * as vscode from 'vscode';

const SIDE = 'diffEditor.renderSideBySide';
const LENS = 'diffEditor.codeLens';
const G = vscode.ConfigurationTarget.Global;

async function api(): Promise<any> {
  const ext = vscode.extensions.getExtension('MarqoChocolate.claude-review')!;
  return (await ext.activate())._test;
}

const cfg = () => vscode.workspace.getConfiguration();
/** In-memory stand-in for the extension's globalState, shared by the simulated windows. */
function memento(): vscode.Memento {
  const m = new Map<string, unknown>();
  return {
    keys: () => [...m.keys()],
    get: (k: string, d?: unknown) => (m.has(k) ? m.get(k) : d),
    update: async (k: string, v: unknown) => void (v === undefined ? m.delete(k) : m.set(k, v)),
  } as vscode.Memento;
}

const globalOf = (key: string) => cfg().inspect(key)?.globalValue;

/** The settings model can lag the file write by a moment: poll until it shows the expected global value. */
async function expectGlobal(key: string, expected: unknown, msg?: string): Promise<void> {
  const end = Date.now() + 5000;
  while (globalOf(key) !== expected && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.strictEqual(globalOf(key), expected, msg);
}

suite('diffEditor settings across windows', () => {
  let t: any;
  let clock = 0;
  let shared: vscode.Memento;
  const now = () => clock;
  let prior: [unknown, unknown];
  const made: any[] = [];
  const win = (id: string) => {
    const w = t.createDiffSettings(id, now, shared);
    made.push(w);
    return w;
  };

  setup(async () => {
    t = await api();
    clock = Date.now();
    prior = [globalOf(SIDE), globalOf(LENS)];
    shared = memento();
    await cfg().update(SIDE, true, G);
    await cfg().update(LENS, false, G);
    await expectGlobal(SIDE, true);
    await expectGlobal(LENS, false);
  });

  teardown(async () => {
    for (const w of made.splice(0)) await w.release();
    await cfg().update(SIDE, prior[0], G);
    await cfg().update(LENS, prior[1], G);
  });

  test('another window without a review tab does not restore while the owner is live', async () => {
    const a = win('A');
    const b = win('B');
    await a.sync(true);
    await expectGlobal(SIDE, false);
    await expectGlobal(LENS, true);
    await b.sync(false); // activation / tab change in a window with no review tab
    await expectGlobal(SIDE, false);
    await expectGlobal(LENS, true);
  });

  test('the last owner closing its tabs restores the user values', async () => {
    const a = win('A');
    const b = win('B');
    await a.sync(true);
    await expectGlobal(SIDE, false);
    await b.sync(true);
    await a.sync(false);
    await expectGlobal(SIDE, false, 'B is still an owner');
    await b.sync(false);
    await expectGlobal(SIDE, true);
    await expectGlobal(LENS, false);
  });

  test('a stale owner is ignored: activation in another window restores', async () => {
    const a = win('A');
    await a.sync(true);
    await expectGlobal(SIDE, false);
    clock += 120_000;
    await win('B').sync(false);
    await expectGlobal(SIDE, true);
    await expectGlobal(LENS, false);
  });

  test('a heartbeat keeps an owner live', async () => {
    const a = win('A');
    await a.sync(true);
    await expectGlobal(SIDE, false);
    clock += 60_000;
    await a.sync(true);
    clock += 60_000;
    await win('B').sync(false);
    await expectGlobal(SIDE, false);
  });

  test('a user edit to a flipped setting during review is preserved on restore', async () => {
    const a = win('A');
    await a.sync(true);
    await expectGlobal(SIDE, false);
    await cfg().update(SIDE, true, G); // user changes it back by hand
    await a.sync(false);
    await expectGlobal(SIDE, true);
    await expectGlobal(LENS, false, 'untouched key still restored');
  });

  test('a key that was unset before the review is removed on restore', async () => {
    await cfg().update(LENS, undefined, G);
    const a = win('A');
    await a.sync(true);
    await expectGlobal(LENS, true);
    await a.sync(false);
    await expectGlobal(LENS, undefined);
  });

  test('dispose as the last owner restores; as a non-last owner it only leaves', async () => {
    const a = win('A');
    const b = win('B');
    await a.sync(true);
    await expectGlobal(SIDE, false);
    await b.sync(true);
    await a.release();
    await expectGlobal(SIDE, false);
    await b.release();
    await expectGlobal(SIDE, true);
    await expectGlobal(LENS, false);
  });
});
