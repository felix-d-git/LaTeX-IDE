// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { EditorView, Decoration } from '@codemirror/view';
import { StateField, StateEffect } from '@codemirror/state';
import * as Y from 'yjs';
import { api } from './api.js';
import { getSession } from './collab.js';
import { t } from './i18n.js';

const setCommentsEffect = StateEffect.define();

function markFor(comment) {
  const from = Math.min(comment.from, comment.to);
  const to = Math.max(comment.from, comment.to);
  if (from === to || comment.resolved || comment.deleted) return null;
  return Decoration.mark({
    class: 'cm-comment-highlight',
    attributes: { 'data-comment-id': comment.id },
  }).range(from, to);
}

function decorationsFrom(list) {
  const ranges = (list || []).map(markFor).filter(Boolean);
  ranges.sort((a, b) => a.from - b.from);
  return Decoration.set(ranges, true);
}

// Per-tab StateField: seeded once from the file's persisted comments when the
// tab is built, afterwards kept in sync via setCommentsEffect dispatches.
export function commentField(initialComments) {
  return StateField.define({
    create() {
      return decorationsFrom(initialComments);
    },
    update(deco, tr) {
      deco = deco.map(tr.changes);
      for (const e of tr.effects) {
        if (e.is(setCommentsEffect)) deco = decorationsFrom(e.value);
      }
      return deco;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

export { setCommentsEffect };

// canAnchor: „Nur lesen“ darf auch keine Anker schreiben (der Server würde die Verbindung mit 4403 schließen).
export function createCommentsManager({ canAnchor = () => true } = {}) {
  let byFile = {};

  async function loadAll() {
    try {
      byFile = (await api.getComments()).comments || {};
    } catch (e) {
      if (!(e.data && e.data.offline)) throw e; // offline and never cached: no comments, no error
      byFile = {};
    }
  }

  // Anchors live in the file's Y.Doc (map "anchors": id -> Yjs relative
  // positions), so they move with every edit - collaborators', external
  // ones, offline ones. The stored offsets are only the fallback.
  // Offsets (Altbestand, MCP) nur verankern, wenn der Text dort noch zum anchorText passt;
  // sonst die erste Fundstelle nehmen. Gibt den (ggf. korrigierten) Kommentar oder null zurueck.
  function verified(s, c) {
    const a = c.anchorText;
    if (!a) return c;
    const text = s.ytext.toString();
    if (text.slice(c.from, c.to) === a) return c;
    const i = text.indexOf(a);
    return i < 0 ? null : { ...c, from: i, to: i + a.length };
  }

  function setAnchor(relPath, c) {
    const s = getSession(relPath);
    if (!s || !canAnchor() || c.from === c.to || c.to > s.ytext.length) return;
    const rel = (i, assoc) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(s.ytext, i, assoc));
    s.ydoc.getMap('anchors').set(c.id, { f: rel(Math.min(c.from, c.to), 0), t: rel(Math.max(c.from, c.to), -1) });
  }

  function getForFile(relPath) {
    const list = byFile[relPath] || [];
    const s = getSession(relPath);
    if (!s) return list;
    const anchors = s.ydoc.getMap('anchors');
    const abs = (j) => {
      const a = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(j), s.ydoc);
      return a ? a.index : null;
    };
    return list.map((c) => {
      const a = anchors.get(c.id);
      if (!a) {
        const v = verified(s, c); // comment from before anchors existed
        if (!v) return { ...c, deleted: true, lost: true }; // Text weg, kein Anker: keine Stelle
        setAnchor(relPath, v);
        return v;
      }
      const from = abs(a.f);
      const to = abs(a.t);
      if (from === null || to === null) return c;
      return { ...c, from, to: Math.max(from, to), ...(to <= from && c.anchorText && { deleted: true }) };
    });
  }

  // Auswahl sofort als Yjs-Relativpositionen festhalten (Mitarbeitende tippen weiter) ...
  function captureRange(relPath, from, to) {
    const s = getSession(relPath);
    if (!s || to > s.ytext.length) return null;
    const rel = (i, assoc) => Y.createRelativePositionFromTypeIndex(s.ytext, i, assoc);
    return { f: rel(from, 0), t: rel(to, -1) };
  }

  // ... und beim Absenden zurueckrechnen; null = Text wurde inzwischen geloescht.
  function resolveRange(relPath, cap, fallback) {
    const s = getSession(relPath);
    if (!s || !cap) return fallback;
    const abs = (r) => Y.createAbsolutePositionFromRelativePosition(r, s.ydoc);
    const f = abs(cap.f);
    const end = abs(cap.t);
    if (!f || !end || end.index <= f.index) return null;
    return { from: f.index, to: end.index };
  }

  async function addComment(relPath, from, to, anchorText, text) {
    const { comment } = await api.addComment(relPath, from, to, anchorText, text);
    byFile[relPath] = [...(byFile[relPath] || []), comment];
    setAnchor(relPath, comment);
    return comment;
  }

  // Liegt im selben Yjs-Schritt wie der eingefügte Vorschlag: schlägt das Löschen des Kommentars
  // danach fehl, fügt ein zweites Annehmen (egal von wem) den Text nicht noch einmal ein.
  const appliedKey = (id) => `applied:${id}`;

  async function removeComment(relPath, id) {
    await api.deleteComment(relPath, id);
    byFile[relPath] = (byFile[relPath] || []).filter((c) => c.id !== id);
    const s = getSession(relPath);
    if (s) for (const key of [id, appliedKey(id)]) s.ydoc.getMap('anchors').delete(key);
  }

  // Vorschlag uebernehmen. Den Zuschlag vergibt der Server nur einmal (zwei Bearbeiter gleichzeitig);
  // Datei und Stelle werden nach dem Warten neu geprueft, erst nach dem Schreiben geht der Kommentar.
  async function acceptSuggestion(relPath, id) {
    const place = () => {
      const s = getSession(relPath);
      const c = getForFile(relPath).find((x) => x.id === id);
      if (!s || !c?.suggestion || s.ytext.toString().slice(c.from, c.to) !== c.suggestion.oldText) {
        throw new Error(t('Die Textstelle wurde inzwischen geändert - Vorschlag kann nicht mehr angewendet werden.'));
      }
      return { s, c };
    };
    const applied = () => getSession(relPath)?.ydoc.getMap('anchors').has(appliedKey(id));
    if (applied()) return removeComment(relPath, id);
    place();
    await api.claimComment(relPath, id);
    if (applied()) return removeComment(relPath, id);
    let target;
    try {
      target = place();
    } catch (e) {
      await api.claimComment(relPath, id, true).catch(() => {});
      throw e;
    }
    const { s, c } = target;
    s.undoManager.stopCapturing();
    s.ydoc.transact(() => {
      s.ytext.delete(c.from, c.to - c.from);
      s.ytext.insert(c.from, c.suggestion.newText);
      s.ydoc.getMap('anchors').set(appliedKey(id), true);
    });
    s.undoManager.stopCapturing();
    await removeComment(relPath, id);
  }

  // Server liefert den ganzen aktualisierten Kommentar (inkl. Antworten) zurueck.
  async function change(relPath, call) {
    const { comment } = await call;
    byFile[relPath] = (byFile[relPath] || []).map((c) => (c.id === comment.id ? comment : c));
  }

  const editComment = (relPath, id, text) => change(relPath, api.editComment(relPath, id, text));
  const addReply = (relPath, id, text) => change(relPath, api.addReply(relPath, id, text));
  const editReply = (relPath, id, rid, text) => change(relPath, api.editReply(relPath, id, rid, text));
  const removeReply = (relPath, id, rid) => change(relPath, api.deleteReply(relPath, id, rid));
  const setResolved = (relPath, id, resolved) => change(relPath, api.resolveComment(relPath, id, resolved));

  return { loadAll, getForFile, captureRange, resolveRange, addComment, removeComment, acceptSuggestion, editComment, addReply, editReply, removeReply, setResolved };
}
