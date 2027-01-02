'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

async function digest(file, signal) {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file, {signal, highWaterMark: 1024 * 1024});
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

// The MSIX resource is readable but Windows can refuse to launch it outside
// the app. The desktop client installs its runnable copy in a versioned folder.
// Match the running package by content, never by date, PATH or version alone.
async function desktopRuntime(bin, signal, local = process.env.LOCALAPPDATA) {
  signal?.throwIfAborted();
  if (!bin || !local || !path.isAbsolute(local) || !path.isAbsolute(bin) ||
      !/[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+__2p2nqsd0c76g0[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(bin))
    return bin;

  const dir = path.join(local, 'OpenAI', 'Codex', 'bin');
  let folders, size;
  try {
    folders = await fs.promises.readdir(dir, {withFileTypes: true});
    size = (await fs.promises.stat(bin)).size;
  } catch { return bin; }

  let expected;
  for (const folder of folders) {
    signal?.throwIfAborted();
    if (!folder.isDirectory() || !/^[0-9a-f]{16}$/i.test(folder.name)) continue;
    const file = path.join(dir, folder.name, 'codex.exe');
    try {
      const stat = await fs.promises.lstat(file);
      if (!stat.isFile() || stat.size !== size) continue;
      if (path.relative(file, await fs.promises.realpath(file)) !== '') continue;
      expected ??= await digest(bin, signal);
      if (await digest(file, signal) === expected) return file;
    } catch {
      signal?.throwIfAborted();
      // A parallel desktop update may remove an older version mid-scan.
    }
  }
  return bin;
}

module.exports = {desktopRuntime};
