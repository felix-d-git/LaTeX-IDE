// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('MCP-Tab kopiert über copyText (Fallback ohne Clipboard-API)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'client', 'src', 'mcpTab.js'), 'utf8');
  assert.match(src, /await copyText\(input\.value\)/);
  assert.doesNotMatch(src, /navigator\.clipboard/);
});
