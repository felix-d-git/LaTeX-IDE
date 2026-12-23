// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { api } from './api.js';
import { linkify } from './helpDialog.js';
import { renderMcpTab } from './mcpTab.js';
import { renderAiTab } from './aiPanel.js';
import { REFERENCES_KEY, referencePrefs } from './latexCompletions.js';
import { normalizeLtUrl, testLanguageTool } from './languageTool.js';
import { FONT_SIZE, fontSizePx } from './fontSize.js';
import { askConfirm, showMessage } from './dialogs.js';
import { lang, setLang, t, tServer } from './i18n.js';

const APPEARANCE_KEY = 'latex-ide-appearance-v1';
const SPELLING_KEY = 'latex-ide-spelling-v1';
const EDITOR_KEY = 'latex-ide-editor-v1';

const DEFAULT_APPEARANCE = { theme: 'light', fontSize: '14.5px', fontFamily: '"Cascadia Code", Consolas, monospace', lineHeight: '1.5' };
const DEFAULT_SPELLING = { enabled: true, lang: 'de', grammar: false, dictionary: [], dictDirty: true };
const DEFAULT_EDITOR = { keybindings: 'none', autocomplete: true, closeBrackets: true, codeCheck: true, pdfViewer: 'builtin', breadcrumbs: true };

function loadJson(key, fallback) {
  try {
    return { ...fallback, ...(JSON.parse(localStorage.getItem(key)) || {}) };
  } catch (e) {
    return { ...fallback };
  }
}

function saveJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
}

export function setupSettingsDialog({ editorMgr, onShowHotkeys, onPdfViewer, onBreadcrumbs, onShowAccount } = {}) {
  const modal = document.getElementById('settings-dialog');
  const btnClose = document.getElementById('btn-close-settings');
  const tabsBar = document.getElementById('settings-tabs');
  const body = document.getElementById('settings-tab-body');

  let appearance = loadJson(APPEARANCE_KEY, DEFAULT_APPEARANCE);
  appearance.fontSize = fontSizePx(appearance.fontSize);
  let spelling = loadJson(SPELLING_KEY, DEFAULT_SPELLING);
  let editorPrefs = loadJson(EDITOR_KEY, DEFAULT_EDITOR);
  let references = referencePrefs();
  let serverSettings = { compiler: 'pdflatex', stopOnFirstError: false, autocompile: false };
  let ltEnabled = null; // LANGUAGETOOL_URL auf dem Server gesetzt?
  let zotero = {};
  let bibFiles = [];
  let activeTab = 'editor';

  // Restore persisted, genuinely-applied preferences on startup, not just
  // when the dialog is opened - font/theme/spellcheck should survive reloads.
  applyTheme(appearance.theme);
  if (editorMgr) {
    editorMgr.setFontSettings(appearance);
    editorMgr.setSpellcheck(spelling);
  }
  applyEditorPrefs();
  onPdfViewer && onPdfViewer(editorPrefs.pdfViewer);
  onBreadcrumbs && onBreadcrumbs(editorPrefs.breadcrumbs);

  // Wörterbuch gehört zum Konto; localStorage ist nur Zwischenspeicher für offline.
  // dictDirty = noch nicht beim Server (Altbestand oder offline geändert) → beim Start vereinigen, sonst gilt der Server.
  // ponytail: offline gelöschte Wörter kommen durch das Vereinigen zurück.
  function saveDictionary(dictionary) {
    spelling = { ...spelling, dictionary, dictDirty: true };
    saveJson(SPELLING_KEY, spelling);
    api.saveDictionary(dictionary).then(() => {
      if (spelling.dictionary !== dictionary) return;
      spelling = { ...spelling, dictDirty: false };
      saveJson(SPELLING_KEY, spelling);
    }).catch(() => {});
  }

  api.getDictionary().then(({ words }) => {
    if (!Array.isArray(words)) return; // Desktop offline
    if (spelling.dictDirty) saveDictionary([...new Set([...(spelling.dictionary || []), ...words])].sort());
    else {
      spelling = { ...spelling, dictionary: words };
      saveJson(SPELLING_KEY, spelling);
    }
    applyEditorPrefs();
    if (isOpen() && activeTab === 'spelling') render();
  }).catch(() => {});

  function applyEditorPrefs() {
    if (!editorMgr) return;
    editorMgr.setPrefs(
      { ...editorPrefs, dark: appearance.theme === 'dark', grammar: !!spelling.grammar, ltUrl: spelling.ltUrl || '', lang: spelling.lang, dictionary: spelling.dictionary || [] },
      {
        onAddWord: (word) => {
          saveDictionary([...new Set([...(spelling.dictionary || []), word])].sort());
          applyEditorPrefs();
          if (isOpen() && activeTab === 'spelling') render();
        },
      }
    );
  }

  function setEditorPref(key, value) {
    editorPrefs = { ...editorPrefs, [key]: value };
    saveJson(EDITOR_KEY, editorPrefs);
    applyEditorPrefs();
  }

  let desktopInfo = null;
  let mcpEl = null;
  function show(tab) {
    mcpEl = null;
    if (typeof tab === 'string' && TAB_RENDERERS[tab]) activeTab = tab;
    modal.classList.remove('hidden');
    if (!desktopInfo) {
      fetch('/api/desktop/info').then((r) => (r.ok ? r.json() : null)).then((d) => {
        if (!d || !d.desktop || desktopInfo) return;
        desktopInfo = d;
        const b = Object.assign(document.createElement('button'), { className: 'tab-btn', textContent: t('Lokale Kopie') });
        b.dataset.settingsTab = 'local';
        tabsBar.appendChild(b);
      }).catch(() => {});
    }
    // No active project (dashboard) -> project tabs keep their defaults.
    api.getSettings().then(({ settings }) => {
      serverSettings = settings;
      render();
    }).catch(() => {});
    api.languageToolStatus().then(({ enabled }) => {
      ltEnabled = enabled;
      render();
    }).catch(() => {});
    api.getZotero().then((z) => {
      zotero = z;
      render();
    }).catch(() => {});
    api.getTree().then(({ tree }) => {
      bibFiles = [];
      const walk = (nodes) => (nodes || []).forEach((n) => (n.type === 'dir' ? walk(n.children) : /\.bib$/i.test(n.path) && bibFiles.push(n.path)));
      walk(tree);
      render();
    }).catch(() => {});
    render();
  }

  function hide() {
    modal.classList.add('hidden');
  }

  function toggle() {
    modal.classList.contains('hidden') ? show() : hide();
  }

  function isOpen() {
    return !modal.classList.contains('hidden');
  }

  function field(labelText, inputEl) {
    const row = document.createElement('label');
    row.className = 'settings-field';
    const span = document.createElement('span');
    span.textContent = labelText;
    row.appendChild(span);
    row.appendChild(inputEl);
    return row;
  }

  function selectField(labelText, options, value, onChange) {
    const select = document.createElement('select');
    for (const opt of options) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      if (opt.value === value) o.selected = true;
      select.appendChild(o);
    }
    select.addEventListener('change', () => onChange(select.value));
    return field(labelText, select);
  }

  function checkboxField(labelText, checked, onChange) {
    const row = document.createElement('label');
    row.className = 'settings-field settings-field-checkbox';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.addEventListener('change', () => onChange(input.checked));
    row.appendChild(input);
    const span = document.createElement('span');
    span.textContent = labelText;
    row.appendChild(span);
    return row;
  }

  function textField(labelText, value, onChange) {
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value;
    input.addEventListener('change', () => onChange(input.value));
    return field(labelText, input);
  }

  function note(text) {
    const p = document.createElement('p');
    p.className = 'settings-note';
    p.textContent = text;
    return p;
  }

  function renderEditorTab() {
    const wrap = document.createElement('div');
    wrap.appendChild(
      selectField(
        t('Tastenbelegung'),
        [
          { value: 'none', label: t('Standard') },
          { value: 'vim', label: 'Vim' },
          { value: 'emacs', label: 'Emacs' },
        ],
        editorPrefs.keybindings,
        (v) => setEditorPref('keybindings', v)
      )
    );
    wrap.appendChild(
      selectField(
        t('PDF-Viewer'),
        [
          { value: 'builtin', label: t('Eingebaut (PDF.js, SyncTeX)') },
          { value: 'browser', label: t('Browser') },
        ],
        editorPrefs.pdfViewer,
        (v) => {
          setEditorPref('pdfViewer', v);
          onPdfViewer && onPdfViewer(v);
        }
      )
    );
    wrap.appendChild(checkboxField(t('Code-Check (Compile-Fehler im Gutter)'), editorPrefs.codeCheck, (c) => setEditorPref('codeCheck', c)));
    wrap.appendChild(checkboxField(t('Auto-Vervollständigung'), editorPrefs.autocomplete, (c) => setEditorPref('autocomplete', c)));
    wrap.appendChild(checkboxField(t('Klammern automatisch schließen'), editorPrefs.closeBrackets, (c) => setEditorPref('closeBrackets', c)));
    wrap.appendChild(
      checkboxField(t('Breadcrumbs (Datei › Abschnitt)'), editorPrefs.breadcrumbs, (c) => {
        setEditorPref('breadcrumbs', c);
        onBreadcrumbs && onBreadcrumbs(c);
      })
    );
    const hotkeysBtn = document.createElement('button');
    hotkeysBtn.textContent = t('Tastenkürzel bearbeiten…');
    hotkeysBtn.addEventListener('click', () => onShowHotkeys && onShowHotkeys());
    wrap.appendChild(hotkeysBtn);
    return wrap;
  }

  function renderSpellingTab() {
    const wrap = document.createElement('div');
    const saveSpelling = (patch) => {
      spelling = { ...spelling, ...patch };
      saveJson(SPELLING_KEY, spelling);
      editorMgr && editorMgr.setSpellcheck(spelling);
      applyEditorPrefs();
    };
    wrap.appendChild(
      selectField(t('Sprache'), [{ value: 'de', label: t('Deutsch') }, { value: 'en', label: t('Englisch') }], spelling.lang, (v) => saveSpelling({ lang: v }))
    );
    wrap.appendChild(checkboxField(t('Rechtschreibprüfung des Browsers'), spelling.enabled, (c) => saveSpelling({ enabled: c })));
    const noServerLt = ltEnabled === false && !spelling.ltUrl;
    const lt = checkboxField(t('Grammatik & Rechtschreibung (LanguageTool)'), !!spelling.grammar && !noServerLt, (c) => saveSpelling({ grammar: c }));
    if (noServerLt) lt.querySelector('input').disabled = true;
    wrap.appendChild(lt);
    if (noServerLt) wrap.appendChild(note(t('Auf diesem Server ist kein LanguageTool eingerichtet (LANGUAGETOOL_URL in der .env). Alternativ unten die URL eines LanguageTool auf deinem eigenen Rechner eintragen.')));
    wrap.appendChild(textField(t('LanguageTool-URL (eigener Rechner)'), spelling.ltUrl || '', (v) => {
      const ltUrl = normalizeLtUrl(v);
      // Wer eine Adresse einträgt, will die Prüfung auch an haben.
      saveSpelling(ltUrl && ltUrl !== spelling.ltUrl ? { ltUrl, grammar: true } : { ltUrl });
      render();
    }));
    const testRow = document.createElement('div');
    testRow.className = 'settings-field';
    testRow.style.cssText = 'flex-direction:row;align-items:center;gap:12px';
    const testBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-secondary', textContent: t('Verbindung testen') });
    const testOut = document.createElement('span');
    testBtn.disabled = noServerLt;
    testBtn.addEventListener('click', async () => {
      testOut.textContent = t('Prüfe …');
      try {
        const n = await testLanguageTool(spelling.ltUrl || '', spelling.lang);
        testOut.textContent = n ? t`LanguageTool antwortet (${spelling.ltUrl || t('Server')}), Testfehler erkannt.` : t('LanguageTool antwortet, hat den Testfehler aber nicht erkannt (Sprache installiert?).');
      } catch (e) {
        testOut.textContent = t`Fehler: ${e.message}`;
      }
    });
    testRow.append(testBtn, testOut);
    wrap.appendChild(testRow);
    wrap.appendChild(note(t("Lokal starten: java -cp languagetool-server.jar org.languagetool.server.HTTPServer --port 8081 --allow-origin und hier http://localhost:8081 eintragen. Die Desktop-App spricht ihn über ihren Proxy an; im Web fragt der Browser direkt (--allow-origin nötig; Safari blockiert HTTPS→http, Chrome fragt ggf. nach Zugriff auf lokale Geräte).")));
    const dict = document.createElement('textarea');
    dict.rows = 6;
    dict.value = (spelling.dictionary || []).join('\n');
    dict.addEventListener('change', () => {
      saveDictionary([...new Set(dict.value.split(/\s+/).filter(Boolean))].sort());
      applyEditorPrefs();
    });
    wrap.appendChild(field(t('Eigenes Wörterbuch (ein Wort pro Zeile; gilt für LanguageTool, die Browser-Prüfung führt ihr eigenes über das Kontextmenü)'), dict));
    return wrap;
  }

  function renderCompilerTab() {
    const wrap = document.createElement('div');
    wrap.appendChild(
      selectField(
        t('Compiler'),
        [
          { value: 'pdflatex', label: 'pdfLaTeX' },
          { value: 'xelatex', label: 'XeLaTeX' },
          { value: 'lualatex', label: 'LuaLaTeX' },
        ],
        serverSettings.compiler,
        async (value) => {
          await saveServer({ compiler: value });
        }
      )
    );
    wrap.appendChild(
      selectField(
        t('Kompilieren im geteilten Projekt'),
        [
          { value: 'individual', label: t('Jeder kompiliert für sich (eigenes PDF)') },
          { value: 'group', label: t('Gruppen-Kompilieren (ein PDF für alle)') },
        ],
        serverSettings.compileMode || 'individual',
        async (value) => {
          await saveServer({ compileMode: value });
        }
      )
    );
    wrap.appendChild(
      checkboxField(t('Beim ersten Fehler anhalten'), serverSettings.stopOnFirstError, async (checked) => {
        await saveServer({ stopOnFirstError: checked });
      })
    );
    wrap.appendChild(
      checkboxField(t('Autocompile (nach jedem Autosave neu kompilieren)'), serverSettings.autocompile, async (checked) => {
        await saveServer({ autocompile: checked });
      })
    );
    return wrap;
  }

  // Fehler (z. B. Server weg) nicht verschlucken; Anzeige bleibt dann beim alten Stand
  async function saveServer(patch) {
    try {
      serverSettings = (await api.saveSettings(patch)).settings;
    } catch (e) {
      render();
      showMessage({ title: t('Speichern fehlgeschlagen'), text: e.message });
    }
  }

  function renderReferencesTab() {
    const wrap = document.createElement('div');
    const saveRefs = (patch) => {
      references = { ...references, ...patch };
      saveJson(REFERENCES_KEY, references);
    };
    wrap.appendChild(
      selectField(
        t('Literatursuche bei \\cite'),
        [
          { value: 'advanced', label: t('Erweitert (Key, Titel, Autor)') },
          { value: 'simple', label: t('Einfach (nur Key)') },
        ],
        references.search,
        (v) => saveRefs({ search: v })
      )
    );
    wrap.appendChild(
      selectField(t('Format beim Zotero-Import'), [{ value: 'bibtex', label: 'BibTeX' }, { value: 'biblatex', label: 'BibLaTeX' }], references.format, (v) => saveRefs({ format: v }))
    );
    if (bibFiles.length) {
      const box = document.createElement('div');
      box.className = 'settings-field';
      box.appendChild(Object.assign(document.createElement('span'), { textContent: t('Literaturdateien für \\cite (keine Auswahl = alle)') }));
      for (const f of bibFiles) {
        box.appendChild(
          checkboxField(f, references.bibFiles.includes(f), (c) =>
            saveRefs({ bibFiles: c ? [...references.bibFiles, f] : references.bibFiles.filter((x) => x !== f) })
          )
        );
      }
      wrap.appendChild(box);
    }
    const zType = document.createElement('select');
    for (const [v, l] of [['user', t('Eigene Bibliothek')], ['group', t('Gruppe')]]) zType.appendChild(new Option(l, v, false, zotero.libraryType === v));
    const zId = Object.assign(document.createElement('input'), { type: 'text', value: zotero.libraryId || '', placeholder: t('Zahl, siehe zotero.org/settings/keys') });
    const zKey = Object.assign(document.createElement('input'), { type: 'password', placeholder: zotero.hasKey ? t('•••• gespeichert') : t('nur für private Bibliotheken') });
    const zSave = Object.assign(document.createElement('button'), { textContent: t('Zotero-Zugang speichern') });
    const zMsg = note('');
    zSave.addEventListener('click', async () => {
      try {
        await api.saveZotero({ libraryType: zType.value, libraryId: zId.value.trim(), apiKey: zKey.value.trim() });
        zotero = await api.getZotero();
        zMsg.textContent = zotero.libraryId ? t('Gespeichert.') : t('Zotero-Zugang entfernt.');
        zKey.value = '';
      } catch (e) {
        zMsg.textContent = e.message;
      }
    });
    const zHelp = document.createElement('ol');
    zHelp.className = 'settings-note';
    for (const s of [
      t('[zotero.org/settings/keys](https://www.zotero.org/settings/keys) öffnen ▸ „Create new private key“.'),
      t('Unter „Personal Library“ „Allow library access“ (Lesen) aktivieren, speichern, den Schlüssel kopieren und unten als API-Key einfügen.'),
      t('Library-ID = „Your userID for use in API calls“ auf der Keys-Seite. Bei Gruppen: Zahl aus der Gruppen-URL (zotero.org/groups/<ID>/…) und Bibliothek „Gruppe“.'),
      t('Speichern, dann Neue Datei ▸ References ▸ Zotero.'),
    ]) zHelp.appendChild(linkify(document.createElement('li'), s));
    wrap.appendChild(zHelp);
    wrap.appendChild(note(t('Der API-Key wird auf dem Server gespeichert und nur für Abrufe bei api.zotero.org verwendet. Zotero ist eine Marke der Corporation for Digital Scholarship; dieses Projekt steht in keiner Verbindung dazu.')));
    wrap.appendChild(field(t('Zotero-Bibliothek'), zType));
    wrap.appendChild(field(t('Zotero User-/Gruppen-ID (leer = Zugang löschen)'), zId));
    wrap.appendChild(field(t('Zotero API-Key'), zKey));
    wrap.appendChild(zSave);
    wrap.appendChild(zMsg);
    return wrap;
  }

  function renderAppearanceTab() {
    const wrap = document.createElement('div');
    wrap.appendChild(selectField(t('Sprache / Language'), [{ value: 'de', label: 'Deutsch' }, { value: 'en', label: 'English' }], lang, setLang));
    wrap.appendChild(
      selectField(t('Farbschema'), [{ value: 'light', label: t('Hell') }, { value: 'dark', label: t('Dunkel') }], appearance.theme, (value) => {
        appearance = { ...appearance, theme: value };
        saveJson(APPEARANCE_KEY, appearance);
        applyTheme(value);
        applyEditorPrefs();
      })
    );
    const size = Object.assign(document.createElement('input'), {
      type: 'number', min: FONT_SIZE.min, max: FONT_SIZE.max, step: FONT_SIZE.step, value: parseFloat(appearance.fontSize),
    });
    size.addEventListener('change', () => {
      appearance = { ...appearance, fontSize: fontSizePx(size.value) };
      size.value = parseFloat(appearance.fontSize);
      saveJson(APPEARANCE_KEY, appearance);
      editorMgr && editorMgr.setFontSettings(appearance);
    });
    wrap.appendChild(field(t('Schriftgröße im Editor (px)'), size));
    wrap.appendChild(
      textField(t('Schriftart im Editor'), appearance.fontFamily, (value) => {
        appearance = { ...appearance, fontFamily: value };
        saveJson(APPEARANCE_KEY, appearance);
        editorMgr && editorMgr.setFontSettings(appearance);
      })
    );
    wrap.appendChild(
      textField(t('Zeilenhöhe im Editor'), appearance.lineHeight, (value) => {
        appearance = { ...appearance, lineHeight: value };
        saveJson(APPEARANCE_KEY, appearance);
        editorMgr && editorMgr.setFontSettings(appearance);
      })
    );
    return wrap;
  }


  // Desktop app only: folder of the local copy; the server moves the projects there.
  function renderLocalTab(info) {
    const wrap = document.createElement('div');
    const input = document.createElement('input');
    input.type = 'text';
    input.value = info.localDir;
    const msg = document.createElement('p');
    const btn = document.createElement('button');
    btn.textContent = t('Ordner ändern und Projekte verschieben');
    btn.addEventListener('click', async () => {
      const dir = input.value;
      const ok = await askConfirm({ title: t('Projekte verschieben'), text: t`Alle lokalen Projekte nach\n${dir}\nverschieben? Der alte Ordner bleibt danach leer. Der Zielordner muss leer oder neu sein.`, okText: t('Verschieben') });
      if (!ok) return;
      btn.disabled = true;
      msg.textContent = t('Verschiebe…');
      const csrf = document.cookie.match(/(?:^|; )csrfToken=([^;]*)/);
      const r = await fetch('/api/desktop/local-dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf ? decodeURIComponent(csrf[1]) : '' },
        body: JSON.stringify({ dir }),
      }).catch(() => null);
      const d = r ? await r.json().catch(() => ({})) : {};
      btn.disabled = false;
      if (r && r.ok) desktopInfo.localDir = d.localDir;
      if (r && r.ok) {
        const done = d.moved === 1 ? t`Fertig: 1 Projekt nach ${d.localDir} verschoben.` : t`Fertig: ${d.moved} Projekte nach ${d.localDir} verschoben.`;
        msg.textContent = d.warning ? `${done} ${tServer(d.warning)}` : done;
      } else msg.textContent = t`Fehler: ${d.error ? tServer(d.error) : t('Keine Antwort')}`;
    });
    wrap.appendChild(field(t('Ordner der lokalen Kopie'), input));
    wrap.appendChild(btn);
    wrap.appendChild(msg);
    return wrap;
  }

  const TAB_RENDERERS = {
    editor: renderEditorTab,
    spelling: renderSpellingTab,
    compiler: renderCompilerTab,
    references: renderReferencesTab,
    appearance: renderAppearanceTab,
    ki: renderAiTab,
    mcp: () => (mcpEl = mcpEl || renderMcpTab()), // kept while open, so a fresh token survives tab switches
  };

  function render() {
    body.innerHTML = '';
    body.appendChild(activeTab === 'local' ? renderLocalTab(desktopInfo) : TAB_RENDERERS[activeTab]());
    for (const btn of tabsBar.querySelectorAll('.tab-btn')) {
      btn.classList.toggle('active', btn.dataset.settingsTab === activeTab);
    }
  }

  tabsBar.addEventListener('click', (e) => {
    if (e.target.closest('[data-settings-link="account"]')) {
      hide();
      onShowAccount && onShowAccount();
      return;
    }
    const btn = e.target.closest('[data-settings-tab]');
    if (!btn) return;
    activeTab = btn.dataset.settingsTab;
    render();
  });

  btnClose.addEventListener('click', hide);

  return { show, hide, toggle, isOpen };
}
