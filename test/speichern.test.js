// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Datenverlust: defekter Verlaufsindex (#284), Schreibfehler im Vault und abgebrochener Download (#287).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const history = require('../server/lib/history');
const { syncFolder } = require('../server/lib/localSync');

const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-save-'));
  test.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test('Verlauf: nach geleertem Index bleiben alle alten Inhalte liegen (#284)', () => {
  const root = tmp();
  const H = path.join(root, '.latex-ide-history');
  const save = (text) => {
    fs.writeFileSync(path.join(root, 'main.tex'), text);
    history.snapshot(root, { trigger: 'compile' });
  };
  for (let i = 0; i < 5; i++) save(`v${i}`);
  fs.writeFileSync(path.join(H, 'index.json'), '');
  save('neu');
  history.prune(root);
  assert.strictEqual(fs.readdirSync(path.join(H, 'blobs')).length, 6);
});

test('Vault: Schreibfehler beim Abgleich beendet den Prozess nicht (#287)', () => {
  const root = tmp();
  const data = path.join(root, 'data');
  const vault = path.join(root, 'vault');
  fs.mkdirSync(data);
  const code = `
    const fs = require('fs');
    const path = require('path');
    const v = require(${JSON.stringify(path.join(__dirname, '..', 'server', 'lib', 'vault.js'))});
    v.start();
    setTimeout(() => {
      const orig = fs.writeFileSync;
      fs.writeFileSync = function (f, ...a) {
        if (String(f).startsWith(process.env.VAULT_DIR)) throw Object.assign(new Error('ENOSPC: voll'), { code: 'ENOSPC' });
        return orig.call(this, f, ...a);
      };
      fs.mkdirSync(path.join(process.env.DATA_DIR, 'leer')); // v.put fuer Ordner
    }, 500);
    setTimeout(() => process.exit(0), 2500);
  `;
  const r = spawnSync(process.execPath, ['-e', code], {
    env: { ...process.env, DATA_KEY: 'a'.repeat(64), DATA_DIR: data, VAULT_DIR: vault },
    encoding: 'utf8', timeout: 20000,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /Spiegeln von leer fehlgeschlagen: ENOSPC/);
});

test('Desktop-Sync: abgebrochener Download hinterlässt keine halbe Datei und wird nie hochgeladen (#287)', async () => {
  const base = tmp();
  const dir = path.join(base, 'P');
  const index = path.join(base, 'sync.json');
  let content = Buffer.from('alt');
  const uploaded = [];
  const io = {
    manifest: async () => ({ files: [{ path: 'main.tex', sha1: sha1(content) }] }),
    download: async () => content,
    upload: async (rel) => uploaded.push(rel),
    remove: async () => {},
  };
  await syncFolder(dir, index, io);
  content = Buffer.from('neuer Stand vom Server');
  // Schreiben bricht nach der Hälfte ab
  const orig = fs.writeFileSync;
  fs.writeFileSync = (f, buf, ...a) => {
    if (!String(f).startsWith(dir)) return orig(f, buf, ...a);
    orig(f, buf.subarray(0, 4));
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  };
  let r;
  try {
    r = await syncFolder(dir, index, io);
  } finally {
    fs.writeFileSync = orig;
  }
  assert.strictEqual(r.errors.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'main.tex'), 'utf8'), 'alt');
  assert.deepStrictEqual(fs.readdirSync(dir), ['main.tex']);
  // Rest eines hart beendeten Prozesses: wird aufgeräumt, nicht hochgeladen
  fs.writeFileSync(path.join(dir, '.latex-ide-part-0123456789ab.tmp'), 'halb');
  await syncFolder(dir, index, io);
  assert.deepStrictEqual(uploaded, []);
  assert.deepStrictEqual(fs.readdirSync(dir), ['main.tex']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'main.tex'), 'utf8'), content.toString());
});
