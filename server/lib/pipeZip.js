// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Sends an archive (#259): an error before the first byte is a normal JSON answer; afterwards the
// connection is cut, so a broken download never looks complete.
module.exports = function pipeZip(archive, res) {
  let failed = false;
  archive.on('error', (err) => {
    if (failed) return; // abort() and a later finalize() report again
    failed = true;
    console.error('[zip]', err.message);
    archive.unpipe(res);
    archive.abort();
    if (res.headersSent) return res.destroy();
    res.removeHeader('Content-Disposition');
    res.removeHeader('Content-Type');
    res.status(500).json({ error: 'Das ZIP konnte nicht erstellt werden.' });
  });
  res.on('close', () => { if (!res.writableFinished) archive.abort(); }); // download cancelled: release buffers and files
  archive.pipe(res);
};
