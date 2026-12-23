// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #259: a file changed on disk while typing is not yet saved - neither side gets lost.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const collab = require('../server/lib/collab');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-ext-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const BASE = 'eins\nzwei\ndrei\nvier\nfünf\n';
const file = (name) => path.join(root, name);
const read = (name) => fs.readFileSync(file(name), 'utf8');
const copies = (stem) => fs.readdirSync(root).filter((f) => f.startsWith(`${stem} (`));

// editText persists at once; applyText on the live Y.Text is what a socket update does (debounced save).
const Y = require('yjs');
const syncProtocol = require('y-protocols/sync');
const encoding = require('lib0/encoding');
const decoding = require('lib0/decoding');

function client(name) {
  fs.writeFileSync(file(name), BASE);
  const handlers = {};
  const doc = new Y.Doc();
  const ws = {
    readyState: 1,
    userId: 'u',
    on: (ev, fn) => (handlers[ev] = fn),
    close() {},
    send(msg, cb) {
      const dec = decoding.createDecoder(new Uint8Array(msg));
      if (decoding.readVarUint(dec) === 0) syncProtocol.readSyncMessage(dec, encoding.createEncoder(), doc, 'server');
      cb?.();
    },
  };
  collab.handleConnection(ws, root, name, null);
  const step1 = encoding.createEncoder();
  encoding.writeVarUint(step1, 0);
  syncProtocol.writeSyncStep1(step1, doc);
  handlers.message(Buffer.from(encoding.toUint8Array(step1)));
  const text = doc.getText('content');
  doc.on('update', (update, origin) => {
    if (origin === 'server') return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, update);
    handlers.message(Buffer.from(encoding.toUint8Array(enc)));
  });
  return {
    text,
    type: (from, to) => {
      const i = text.toString().indexOf(from);
      doc.transact(() => {
        text.delete(i, from.length);
        text.insert(i, to);
      });
    },
    end: () => {
      collab.flushRoot(root);
      handlers.close();
    },
  };
}

const external = (name, content, reported) => {
  fs.writeFileSync(file(name), content);
  if (reported) collab.applyExternalText(root, name, content);
};

for (const reported of [true, false]) {
  const how = reported ? 'vom Watcher gemeldet' : 'vor dem Watcher gespeichert';

  test(`verschiedene Zeilen werden zusammengeführt (${how})`, () => {
    const name = `m${+reported}.tex`;
    const c = client(name);
    c.type('eins', 'EINS getippt');
    external(name, BASE.replace('fünf', 'FÜNF extern'), reported);
    c.end();
    const want = 'EINS getippt\nzwei\ndrei\nvier\nFÜNF extern\n';
    assert.strictEqual(read(name), want);
    assert.strictEqual(c.text.toString(), want);
    assert.deepStrictEqual(copies(`m${+reported}`), []);
  });

  test(`dieselbe Zeile: Editor bleibt, externe Fassung als zweite Datei (${how})`, () => {
    const name = `k${+reported}.tex`;
    const c = client(name);
    const outside = BASE.replace('drei', 'DREI extern');
    c.type('drei', 'DREI getippt');
    external(name, outside, reported);
    c.end();
    assert.strictEqual(read(name), BASE.replace('drei', 'DREI getippt'));
    const [copy, ...more] = copies(`k${+reported}`);
    assert.deepStrictEqual(more, []);
    assert.match(copy, /extern geändert.*\.tex$/);
    assert.strictEqual(read(copy), outside);
  });
}

test('ohne ungespeicherte Eingaben wird die externe Änderung einfach übernommen', () => {
  const c = client('o.tex');
  external('o.tex', 'neu\n', true);
  c.end();
  assert.strictEqual(read('o.tex'), 'neu\n');
  assert.strictEqual(c.text.toString(), 'neu\n');
  assert.deepStrictEqual(copies('o'), []);
});

test('extern nicht mehr UTF-8: Datei bleibt, Getipptes als zweite Datei', () => {
  const c = client('l.tex');
  c.type('eins', 'EINS getippt');
  fs.writeFileSync(file('l.tex'), Buffer.from([0xe4]));
  collab.applyExternalText(root, 'l.tex', null);
  assert.deepStrictEqual(fs.readFileSync(file('l.tex')), Buffer.from([0xe4]));
  assert.strictEqual(read(copies('l')[0]), BASE.replace('eins', 'EINS getippt'));
});

test('sehr langer Dateiname: die zweite Fassung wird gekürzt benannt, statt das Speichern zu blockieren', () => {
  const name = `${'ä'.repeat(120)}.tex`; // 244 bytes
  const c = client(name);
  c.type('drei', 'DREI getippt');
  external(name, BASE.replace('drei', 'DREI extern'), true);
  c.end();
  assert.match(read(name), /DREI getippt/);
  const [copy] = fs.readdirSync(root).filter((f) => f.includes('extern geändert') && f.startsWith('ää'));
  assert.ok(Buffer.byteLength(copy) <= 255 && copy.endsWith('.tex'), copy);
  assert.match(read(copy), /DREI extern/);
});

test('Dateiname an der Grenze von 255 Bytes: öffnen, speichern, umbenennen', () => {
  const name = `${'ö'.repeat(125)}.tex`; // 254 bytes
  const c = client(name);
  c.type('drei', 'DREI getippt');
  const epoch = collab.getEpoch(root, name);
  c.end();
  assert.match(read(name), /DREI getippt/);
  collab.onPathMoved(root, name, 'kurz.tex');
  fs.renameSync(file(name), file('kurz.tex'));
  assert.strictEqual(collab.getEpoch(root, 'kurz.tex'), epoch); // the state moved along
  const names = fs.readdirSync(path.join(root, '.latex-ide-yjs'), { recursive: true }).map((f) => path.basename(f));
  assert.deepStrictEqual(names.filter((n) => Buffer.byteLength(n) > 255), []);
});
