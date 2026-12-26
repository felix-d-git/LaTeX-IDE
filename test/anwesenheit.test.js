// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #287: eine Verbindung meldet nur ihre eigene Yjs-Kennung und den Namen aus ihrer Sitzung.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const Y = require('yjs');
const awarenessProtocol = require('y-protocols/awareness');
const encoding = require('lib0/encoding');
const decoding = require('lib0/decoding');
const collab = require('../server/lib/collab');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-aw-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
fs.writeFileSync(path.join(root, 'a.tex'), 'Hallo');

// Client wie y-websocket: eigenes Awareness, empfängt, was der Server weiterreicht.
function connect(userId, userName, doc = new Y.Doc()) {
  const aw = new awarenessProtocol.Awareness(doc);
  const ws = new EventEmitter();
  Object.assign(ws, { readyState: 1, userId, userName });
  ws.send = (msg, cb) => {
    const dec = decoding.createDecoder(new Uint8Array(msg));
    if (decoding.readVarUint(dec) === 1) awarenessProtocol.applyAwarenessUpdate(aw, decoding.readVarUint8Array(dec), 'server');
    cb?.();
  };
  ws.close = () => {
    ws.readyState = 3;
    ws.emit('close');
  };
  collab.handleConnection(ws, root, 'a.tex', null, false);
  // Sendet die Zustände beliebiger Kennungen aus einem beliebigen Awareness.
  const report = (from = aw, ids = [from.clientID]) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 1);
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(from, ids));
    ws.emit('message', encoding.toUint8Array(enc));
  };
  const say = (name) => {
    aw.setLocalStateField('user', { id: name, name, color: '#111111' });
    report();
  };
  return { ws, aw, doc, say, report };
}
const seen = (c) => Object.fromEntries([...c.aw.getStates()].filter(([id, s]) => s.user && id !== c.aw.clientID).map(([id, s]) => [id, `${s.user.id}:${s.user.name}`]));

test('Name aus der Sitzung, fremde Kennungen verworfen, Reconnect und Trennen', (t) => {
  const alice = connect('a', 'alice');
  alice.say('alice');
  const watcher = connect('w', 'watcher');
  watcher.say('watcher');
  const eve = connect('e', 'eve');
  const all = [alice, watcher, eve];
  t.after(() => all.forEach((c) => { c.ws.close(); c.aw.destroy(); }));
  const idA = alice.doc.clientID;

  eve.say('alice'); // gibt sich als alice aus
  assert.equal(seen(watcher)[eve.doc.clientID], 'e:eve');

  // alices Kennung mit höherem Zähler überschreiben bzw. entfernen
  const forged = new awarenessProtocol.Awareness(Object.assign(new Y.Doc(), { clientID: idA }));
  t.after(() => forged.destroy());
  for (let i = 0; i < 5; i++) forged.setLocalState({ user: { name: 'gefälscht' } });
  eve.report(forged);
  forged.setLocalState(null);
  eve.report(forged, [idA]);
  assert.equal(seen(watcher)[idA], 'a:alice');
  // auch als erste Meldung einer neuen Verbindung nicht
  const eve2 = connect('e', 'eve');
  all.push(eve2);
  forged.setLocalState({ user: { name: 'gefälscht' } });
  eve2.report(forged);
  assert.equal(seen(watcher)[idA], 'a:alice');
  eve2.ws.close();
  assert.equal(seen(watcher)[idA], 'a:alice');

  // Reconnect mit neuer Kennung, alte Verbindung noch offen und dann getrennt
  const again = connect('a', 'alice');
  all.push(again);
  again.say('alice');
  assert.equal(seen(watcher)[again.doc.clientID], 'a:alice');
  alice.ws.close();
  assert.equal(seen(watcher)[idA], undefined);

  // Reconnect mit derselben Kennung, bevor die alte Verbindung weg ist
  const same = connect('a', 'alice', again.doc);
  all.push(same);
  same.say('alice');
  again.ws.close();
  assert.equal(seen(watcher)[again.doc.clientID], 'a:alice');
  same.ws.close();
  assert.equal(seen(watcher)[again.doc.clientID], undefined);
});
