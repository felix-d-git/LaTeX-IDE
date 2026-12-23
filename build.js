// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const esbuild = require('esbuild');
const path = require('path');
const fs = require('fs');
// .env first: legal.js reads SOURCE_URL / UPDATE_REPO for the bundle banner.
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
const legal = require('./server/lib/legal');

const watch = process.argv.includes('--watch');
// --serve: start the server in this process after the first build (npm run dev; "&" does not background on Windows cmd).
const serve = process.argv.includes('--serve');

const outDir = path.join(__dirname, 'client', 'dist');

// Files copied from node_modules to client/dist as they are (from: repo-relative, to: below
// client/dist). scripts/licenses.js checks their packages like the bundled ones.
const COPIED = [
  // pdf.js worker (workerSrc in pdfViewer.js)
  { from: 'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs', to: 'pdf.worker.min.mjs' },
  // Decoders for JPEG 2000 and JBIG2 images, colour management (wasmUrl in pdfViewer.js, visualEditor.js).
  ...['openjpeg.wasm', 'jbig2.wasm', 'qcms_bg.wasm'].map((f) => ({ from: `node_modules/pdfjs-dist/wasm/${f}`, to: `pdfjs-wasm/${f}` })),
];

function copyFromNodeModules() {
  for (const { from, to } of COPIED) {
    const dest = path.join(outDir, to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(__dirname, from), dest);
  }
}

// codemirror-emacs registriert seine Befehle (yank, killLine …) in einem als @__PURE__ markierten
// Aufruf; esbuild strich ihn, im Bundle taten die Emacs-Tasten dann nichts.
const keepEmacsCommands = {
  name: 'keep-emacs-commands',
  setup(build) {
    build.onLoad({ filter: /codemirror-emacs[\\/]dist[\\/]index\.js$/ }, async ({ path: file }) => ({
      contents: (await fs.promises.readFile(file, 'utf8')).replaceAll('/*@__PURE__*/EmacsHandler.', 'EmacsHandler.'),
      loader: 'js',
    }));
  },
};

const options = {
  plugins: [keepEmacsCommands],
  entryPoints: [path.join(__dirname, 'client', 'src', 'main.js')],
  bundle: true,
  outfile: path.join(outDir, 'bundle.js'),
  // Input paths in the metafile relative to the repo, whatever the current directory.
  absWorkingDir: __dirname,
  // Lists every bundled input; scripts/licenses.js checks the node_modules ones (bundleMetafile).
  metafile: true,
  sourcemap: true,
  format: 'esm',
  target: 'es2020',
  loader: { '.css': 'text' },
  // License notice in every copy of the bundle. esbuild drops pdf.js' @licstart header (not a legal
  // comment for it), so its copyright and license line is repeated here (test/licenses.test.js
  // compares it with legacy/build/pdf.mjs). Every bundled package is in THIRD_PARTY_NOTICES.md.
  banner: {
    js: [
      `/*! LaTeX-IDE ${legal.VERSION} - ${legal.COPYRIGHT}`,
      ` * AGPL-3.0-only, WITHOUT ANY WARRANTY. Source: ${legal.SOURCE_LINK}`,
      ' * Includes third-party code, among others:',
      ' *   pdf.js - Copyright 2024 Mozilla Foundation - Apache-2.0 (http://www.apache.org/licenses/LICENSE-2.0),',
      ' *     with core-js - Copyright Denis Pushkarev, CoreJS Company - MIT',
      ' *     and the webpack runtime - Copyright JS Foundation and other contributors - MIT',
      ' *   CodeMirror, Lezer, @replit/codemirror-vim, @replit/codemirror-emacs, style-mod, w3c-keyname, crelt',
      ' *     - Copyright Marijn Haverbeke and others - MIT',
      ' *   KaTeX - Copyright Khan Academy and other contributors - MIT; its SVG glyphs come from the KaTeX fonts',
      ' *     - Copyright Design Science, Inc., Khan Academy - OFL-1.1',
      ' *   Yjs, y-indexeddb - Copyright Kevin Jahns, RWTH Aachen University - MIT',
      ' *   lib0, y-protocols, y-websocket, y-codemirror.next - Copyright Kevin Jahns - MIT',
      ' * Full license texts and notices: /licenses',
      ' */',
    ].join('\n'),
  },
};

// Metafile of the client bundle, built in memory with the same options (nothing written).
async function bundleMetafile() {
  const result = await esbuild.build({ ...options, write: false, logLevel: 'silent' });
  return result.metafile;
}

// Source link of the banner for lib/legal.js: where .git is missing at run time (installer
// packages, Docker image), /source shows the same link as the banner (builtLink).
function writeSourceInfo(dir = outDir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({ version: legal.VERSION, link: legal.SOURCE_LINK }) + '\n');
}

async function run() {
  // The banner links the checkout's commit (lib/legal.js); local changes are not in it.
  if (legal.SOURCE_WARNING) console.warn(`build.js: Warnung: ${legal.SOURCE_WARNING}`);
  copyFromNodeModules();
  writeSourceInfo();
  if (watch) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
    console.log('esbuild: watching client/src for changes...');
    if (serve) require('./server/index.js');
  } else {
    await esbuild.build(options);
    console.log('esbuild: client bundle built.');
  }
}

module.exports = { COPIED, options, bundleMetafile, writeSourceInfo };

if (require.main === module) {
  run().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
