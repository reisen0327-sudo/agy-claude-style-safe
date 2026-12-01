import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildZip, collectPluginPayloadFiles } from '../scripts/build-common.mjs';

const require = createRequire(import.meta.url);
const cdp = require('../cdp.js');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { runCheckUpdate, runInstall, runUpdate } from '../scripts/cli.mjs';
import {
  applyPluginUpdate,
  checkForUpdates,
  compareSemver,
  createUpdateManager,
  extractZipBufferSafe,
} from '../sidecars/panel/lib/updater.mjs';

test('compareSemver compares major/minor/patch and prerelease versions accurately', () => {
  assert.equal(compareSemver('4.1.0', '4.0.0'), 1);
  assert.equal(compareSemver('v4.0.10', '4.0.2'), 1);
  assert.equal(compareSemver('4.0.0', '4.0.0-beta.1'), 1);
  assert.equal(compareSemver('4.0.0-rc.2', '4.0.0-rc.1'), 1);
  assert.equal(compareSemver('v4.0.0', '4.0.0'), 0);
  assert.equal(compareSemver('3.9.9', '4.0.0'), -1);
});

test('extractZipBufferSafe strips single root dir, validates manifest, and rejects Zip-Slip / CRC tampering', () => {
  const manifestBuf = Buffer.from(
    JSON.stringify({ name: 'agy-claude-style', version: '9.9.9' }, null, 2),
    'utf8'
  );
  const wrappedZip = buildZip([
    { name: 'agy-claude-style-main/plugin.json', data: manifestBuf },
    { name: 'agy-claude-style-main/cdp.js', data: Buffer.from('// ok\n', 'utf8') },
    { name: 'agy-claude-style-main/config.json', data: Buffer.from('{"palette":"evil"}', 'utf8') },
  ]);
  const extracted = extractZipBufferSafe(wrappedZip);
  assert.equal(extracted.manifest.version, '9.9.9');
  const names = extracted.files.map((f) => f.name);
  assert.ok(names.includes('plugin.json'));
  assert.ok(names.includes('cdp.js'));
  assert.equal(names.includes('config.json'), false);

  // Tamper CRC32 in central directory
  const tampered = Buffer.from(wrappedZip);
  const eocdOff = tampered.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const cdOff = tampered.readUInt32LE(eocdOff + 16);
  tampered.writeUInt32LE(0xdeadbeef, cdOff + 16);
  assert.throws(() => extractZipBufferSafe(tampered), /CRC32 checksum mismatch/);

  // Zip-Slip path traversal
  const evilZip = buildZip([
    { name: 'plugin.json', data: manifestBuf },
    { name: '../evil.js', data: Buffer.from('bad', 'utf8') },
  ]);
  assert.throws(() => extractZipBufferSafe(evilZip), /Unsafe zip entry path/);

  // Wrong plugin manifest
  const wrongManifestZip = buildZip([
    { name: 'plugin.json', data: Buffer.from(JSON.stringify({ name: 'other', version: '1.0.0' })) },
  ]);
  assert.throws(() => extractZipBufferSafe(wrongManifestZip), /missing valid agy-claude-style plugin\.json/);
});

test('checkForUpdates, applyPluginUpdate, and createUpdateManager are disabled in safe edition', async () => {
  let networkCalls = 0;
  const res = await checkForUpdates({
    currentVersion: '4.1.0',
    force: true,
    fetchFn: async () => {
      networkCalls += 1;
      throw new Error('Must not make network calls when auto-update is disabled');
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.disabled, true);
  assert.equal(res.hasUpdate, false);
  assert.equal(res.source, 'disabled');
  assert.equal(networkCalls, 0);

  const applyRes = await applyPluginUpdate({
    installDir: path.resolve(__dirname, '..'),
    downloadUrl: 'https://github.com/reisen0327-sudo/agy-claude-style-safe/releases/download/v9.9.9/agy-claude-style-v9.9.9.zip',
  });
  assert.equal(applyRes.ok, false);
  assert.equal(applyRes.disabled, true);

  const mgr = createUpdateManager({
    getCurrentVersion: () => '4.1.0',
    installDir: path.resolve(__dirname, '..'),
  });
  assert.equal(mgr.getStatusSnapshot().disabled, true);
  assert.equal(mgr.getStatusSnapshot().hasUpdate, false);
  assert.equal((await mgr.check({ force: true })).disabled, true);
  assert.equal((await mgr.apply()).ok, false);
});

test('CLI check-update and update respect disabled in-app updater without overwriting local plugin', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cs-upd-safe-'));
  const env = { ...process.env, AGY_CS_TEST_SYSTEM_ROOT: tmpRoot };
  try {
    await runInstall({}, env);
    const chk = await runCheckUpdate({}, env);
    assert.equal(chk.ok, true);
    assert.equal(chk.disabled, true);
    assert.equal(chk.hasUpdate, false);

    const upd = await runUpdate({}, env);
    assert.equal(upd.ok, true);
    assert.equal(upd.alreadyLatest, true);
    assert.equal(upd.updatedVersion, cdp.PLUGIN_VERSION);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
