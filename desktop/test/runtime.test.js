'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {desktopRuntime} = require('../runtime');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirten-runtime-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  function write(parts, data) {
    const folder = path.join(dir, ...parts);
    fs.mkdirSync(folder, {recursive:true});
    const file = path.join(folder, 'codex.exe');
    fs.writeFileSync(file, data);
    return file;
  }
  const bin = write(['WindowsApps','OpenAI.Codex_1_x64__2p2nqsd0c76g0','app','resources'], 'build-A');
  const local = (folder, data) => write(['OpenAI', 'Codex', 'bin', folder], data);
  return {dir, bin, local};
}

test('desktop matches the packaged program by contents even with other builds installed', async t => {
  const {dir, bin, local} = setup(t);
  assert.equal(await desktopRuntime(bin, undefined, dir), bin);
  local('0000000000000001', 'build-B');
  local('0000000000000002', 'unrelated');
  local('other', 'build-A');
  assert.equal(await desktopRuntime(bin, undefined, dir), bin);
  const same = local('0000000000000003', 'build-A');
  assert.equal(await desktopRuntime(bin, undefined, dir), same);
  fs.writeFileSync(same, 'build-B');
  assert.equal(await desktopRuntime(bin, undefined, dir), bin);
});

test('do not substitute a different installation or continue after cancellation', async t => {
  const {dir, bin, local} = setup(t);
  local('0000000000000001', 'build-A');
  const other = local('0000000000000002', 'build-A');
  assert.equal(await desktopRuntime(other, undefined, dir), other);
  await assert.rejects(desktopRuntime(bin, AbortSignal.abort(), dir), {name:'AbortError'});
});
