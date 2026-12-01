// Shared zero-dependency update checker, safe pure-Node ZIP extractor,
// atomic in-place plugin upgrader, and Language Server hot-reloader for AGY Claude Style.
import { execFile, execFileSync, spawn } from 'node:child_process';
import dns from 'node:dns';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { isPidAlive } from './sidecar-owner.mjs';

try {
  dns.setDefaultResultOrder?.('ipv4first');
} catch {}

const execFileAsync = promisify(execFile);

export const PLUGIN_NAME = 'agy-claude-style';
export const REPO_OWNER = 'reisen0327-sudo';
export const REPO_NAME = 'agy-claude-style-safe';
export const REPO_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;
export const RELEASES_PAGE_URL = `${REPO_URL}/releases`;
export const DEFAULT_UPDATE_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_ZIP_BYTES = 64 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;

const ALLOWED_REMOTE_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'cdn.jsdelivr.net',
]);

const SKIP_TOP_DIRS = new Set(['.git', 'dist', 'node_modules', 'installer', 'test', 'wallpapers']);
const SKIP_BASE_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.watch.pid', 'watch.log', 'config.json']);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeAtomicText(filePath, text) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      copyFileSync(tmp, filePath);
    } catch {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
      throw err;
    }
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
  }
}

function writeAtomicJson(filePath, obj) {
  writeAtomicText(filePath, JSON.stringify(obj, null, 2) + '\n');
}

export function getPlatformInstallCommand(platform = process.platform) {
  if (platform === 'win32') {
    return `irm https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/install.ps1 | iex`;
  }
  return `curl -fsSL https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/install.sh | bash`;
}

export function normalizeSemver(raw = '') {
  const s = String(raw || '').trim().replace(/^v/i, '').split('+')[0].trim();
  const m = s.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]) || 0,
    minor: Number(m[2] ?? 0) || 0,
    patch: Number(m[3] ?? 0) || 0,
    prerelease: m[4] ? m[4].split('.').filter(Boolean) : [],
    raw: s,
  };
}

/**
 * SemVer 2.0 comparison: returns 1 if a > b, -1 if a < b, 0 if equal/uncomparable.
 */
export function compareSemver(a, b) {
  const pa = normalizeSemver(a);
  const pb = normalizeSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const na = Number(ai);
      const nb = Number(bi);
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai > bi ? 1 : -1;
    }
  }
  return 0;
}

export function isAllowedRemoteUrl(rawUrl, { allowCustomUrlForTest = false } = {}) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (allowCustomUrlForTest) {
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    }
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_REMOTE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function buildDeterministicZipUrl(version) {
  const clean = String(version || '').trim().replace(/^v/i, '');
  if (!clean) return `${REPO_URL}/archive/refs/heads/main.zip`;
  return `${REPO_URL}/releases/download/v${clean}/agy-claude-style-v${clean}.zip`;
}

function buildReleaseNotesPreview(body = '', maxLen = 1200) {
  const text = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  return text.length > maxLen ? `${text.slice(0, maxLen).trimEnd()}…` : text;
}

function hasEnvProxyConfigured(env = process.env) {
  return Boolean(
    env?.HTTPS_PROXY ||
      env?.https_proxy ||
      env?.HTTP_PROXY ||
      env?.http_proxy ||
      env?.ALL_PROXY ||
      env?.all_proxy
  );
}

function fetchViaHttpConnectTunnel(targetUrl, { proxyUrl, headers = {}, redirect = 'follow', timeoutMs = 10000, maxRedirects = 5 } = {}) {
  const visit = (curUrl, hopsLeft) =>
    new Promise((resolvePromise, rejectPromise) => {
      let target;
      let proxy;
      try {
        target = new URL(curUrl);
        proxy = new URL(proxyUrl);
      } catch (err) {
        rejectPromise(err);
        return;
      }
      if (target.protocol !== 'https:') {
        rejectPromise(new Error('CONNECT tunnel supports HTTPS target URLs only'));
        return;
      }
      const targetPort = Number(target.port) || 443;
      const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
      const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
      const connectHeaders = {
        Host: `${target.hostname}:${targetPort}`,
      };
      if (proxy.username || proxy.password) {
        const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
        connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
      }

      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      const timer = setTimeout(() => {
        try { connectReq.destroy(); } catch {}
        done(rejectPromise, new Error('Proxy request timeout'));
      }, Math.max(1000, timeoutMs));

      const connectReq = http.request({
        host: proxyHost,
        port: proxyPort,
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: connectHeaders,
      });

      connectReq.on('connect', (connectRes, socket) => {
        if (connectRes.statusCode !== 200) {
          socket.destroy();
          done(rejectPromise, new Error(`Proxy CONNECT HTTP ${connectRes.statusCode}`));
          return;
        }
        const tlsSocket = tls.connect({
          socket,
          servername: target.hostname,
        });
        const req = https.request(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: 'GET',
            createConnection: () => tlsSocket,
            headers: {
              'User-Agent': 'agy-claude-style-updater/4.0.0',
              ...headers,
            },
          },
          (res) => {
            const status = Number(res.statusCode || 0);
            const loc = res.headers?.location ? String(res.headers.location) : '';
            if (status >= 300 && status < 400 && loc && redirect === 'follow') {
              res.resume();
              if (hopsLeft <= 0) {
                done(rejectPromise, new Error('Too many redirects'));
                return;
              }
              let nextUrl;
              try {
                nextUrl = new URL(loc, curUrl).toString();
              } catch (err) {
                done(rejectPromise, err);
                return;
              }
              if (!isAllowedRemoteUrl(nextUrl)) {
                done(rejectPromise, new Error(`Blocked redirect host: ${nextUrl}`));
                return;
              }
              clearTimeout(timer);
              settled = true;
              visit(nextUrl, hopsLeft - 1).then(resolvePromise, rejectPromise);
              return;
            }

            const chunks = [];
            let total = 0;
            res.on('data', (c) => {
              total += c.length;
              if (total > MAX_ZIP_BYTES) {
                req.destroy(new Error('Response exceeds max allowed size'));
                return;
              }
              chunks.push(c);
            });
            res.on('end', () => {
              const buf = Buffer.concat(chunks);
              const lowerHeaders = new Map(
                Object.entries(res.headers || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v ?? '')])
              );
              done(resolvePromise, {
                ok: status >= 200 && status < 300,
                status,
                url: curUrl,
                headers: {
                  get(name) {
                    return lowerHeaders.get(String(name || '').toLowerCase()) ?? null;
                  },
                },
                async text() {
                  return buf.toString('utf8');
                },
                async json() {
                  return JSON.parse(buf.toString('utf8'));
                },
                async arrayBuffer() {
                  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
                },
              });
            });
            res.on('error', (err) => done(rejectPromise, err));
          }
        );
        req.on('error', (err) => done(rejectPromise, err));
        req.end();
      });

      connectReq.on('error', (err) => done(rejectPromise, err));
      connectReq.end();
    });

  return visit(targetUrl, maxRedirects);
}

function fetchDirectHttpsIpv4(targetUrl, { headers = {}, redirect = 'follow', timeoutMs = 3500, maxRedirects = 4 } = {}) {
  const visit = (curUrl, hopsLeft) =>
    new Promise((resolvePromise, rejectPromise) => {
      let target;
      try {
        target = new URL(curUrl);
      } catch (err) {
        rejectPromise(err);
        return;
      }
      if (target.protocol !== 'https:' || !isAllowedRemoteUrl(curUrl)) {
        rejectPromise(new Error(`Disallowed direct URL: ${curUrl}`));
        return;
      }
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      const timer = setTimeout(() => {
        try { req.destroy(); } catch {}
        done(rejectPromise, new Error('Direct IPv4 HTTPS timeout'));
      }, Math.max(800, timeoutMs));

      const req = https.request(
        {
          hostname: target.hostname,
          port: Number(target.port) || 443,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          agent: false,
          family: 4,
          headers: {
            'User-Agent': 'agy-claude-style-updater/4.0.0',
            ...headers,
          },
        },
        (res) => {
          const status = Number(res.statusCode || 0);
          const loc = res.headers?.location ? String(res.headers.location) : '';
          if (status >= 300 && status < 400 && loc && redirect === 'follow') {
            res.resume();
            if (hopsLeft <= 0) {
              done(rejectPromise, new Error('Too many redirects'));
              return;
            }
            let nextUrl;
            try {
              nextUrl = new URL(loc, curUrl).toString();
            } catch (err) {
              done(rejectPromise, err);
              return;
            }
            if (!isAllowedRemoteUrl(nextUrl)) {
              done(rejectPromise, new Error(`Blocked redirect host: ${nextUrl}`));
              return;
            }
            clearTimeout(timer);
            settled = true;
            visit(nextUrl, hopsLeft - 1).then(resolvePromise, rejectPromise);
            return;
          }
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total > MAX_ZIP_BYTES) {
              req.destroy(new Error('Response exceeds max allowed size'));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            const lowerHeaders = new Map(
              Object.entries(res.headers || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v ?? '')])
            );
            done(resolvePromise, {
              ok: status >= 200 && status < 300,
              status,
              url: curUrl,
              headers: {
                get(name) {
                  return lowerHeaders.get(String(name || '').toLowerCase()) ?? null;
                },
              },
              async text() {
                return buf.toString('utf8');
              },
              async json() {
                return JSON.parse(buf.toString('utf8'));
              },
              async arrayBuffer() {
                return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
              },
            });
          });
          res.on('error', (err) => done(rejectPromise, err));
        }
      );
      req.on('error', (err) => done(rejectPromise, err));
      req.end();
    });

  return visit(targetUrl, maxRedirects);
}

async function fetchRemote(url, opts = {}, { fetchFn = globalThis.fetch, proxyConfig = null, allowCustomUrlForTest = false, timeoutMs = 4200 } = {}) {
  if (!isAllowedRemoteUrl(url, { allowCustomUrlForTest })) {
    throw new Error(`Disallowed remote URL: ${url}`);
  }
  const hasExplicitFetch = typeof fetchFn === 'function' && fetchFn !== globalThis.fetch;
  const rawProxyUrl = proxyConfig?.proxyEnabled ? String(proxyConfig?.proxyUrl || '').trim() : '';
  let parsedProxy = null;
  if (rawProxyUrl) {
    try {
      parsedProxy = new URL(rawProxyUrl);
    } catch {}
  }

  // If standalone HTTP proxy is configured in config.json and process env does not already carry proxy env,
  // tunnel HTTPS requests through the configured HTTP proxy so updates work even before an IDE restart.
  if (
    !hasExplicitFetch &&
    !hasEnvProxyConfigured() &&
    parsedProxy &&
    (parsedProxy.protocol === 'http:' || parsedProxy.protocol === 'https:') &&
    String(url).startsWith('https://')
  ) {
    try {
      return await fetchViaHttpConnectTunnel(url, {
        proxyUrl: rawProxyUrl,
        headers: opts.headers || {},
        redirect: opts.redirect || 'follow',
        timeoutMs,
      });
    } catch {
      // Fall through to direct IPv4 / fetch if configured standalone proxy is temporarily down
    }
  }

  try {
    const res = await fetchFn(url, {
      method: opts.method || 'GET',
      redirect: opts.redirect || 'follow',
      headers: {
        'User-Agent': 'agy-claude-style-updater/4.0.0',
        ...(opts.headers || {}),
      },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (res?.url && !isAllowedRemoteUrl(res.url, { allowCustomUrlForTest })) {
      throw new Error(`Disallowed redirect target: ${res.url}`);
    }
    return res;
  } catch (err) {
    if (!hasExplicitFetch && hasEnvProxyConfigured() && String(url).startsWith('https://') && isAllowedRemoteUrl(url)) {
      try {
        return await fetchDirectHttpsIpv4(url, {
          headers: opts.headers || {},
          redirect: opts.redirect || 'follow',
          timeoutMs: Math.min(3500, timeoutMs),
        });
      } catch {}
    }
    throw err;
  }
}

function readUpdateCache(cachePath) {
  if (!cachePath || !existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return null;
}

export function isGitCheckoutDir(installDir) {
  if (!installDir) return false;
  return existsSync(join(installDir, '.git'));
}

export function resolveInstalledVersion(installDir, fallback = '4.0.0') {
  if (installDir) {
    const pj = join(installDir, 'plugin.json');
    if (existsSync(pj)) {
      try {
        const ver = String(JSON.parse(readFileSync(pj, 'utf8'))?.version || '').trim();
        if (ver) return ver;
      } catch {}
    }
  }
  return String(fallback || '4.0.0').trim();
}

function parseTagFromUrl(rawUrl = '') {
  const m = String(rawUrl || '').match(/\/releases\/tag\/(v?[0-9]+\.[0-9]+\.[0-9]+[^\s/?#]*)/i);
  return m ? m[1] : '';
}

export async function checkForUpdates({
  currentVersion = '4.0.0',
  installDir = '',
  platform = process.platform,
} = {}) {
  const curVer = String(currentVersion || resolveInstalledVersion(installDir)).trim() || '4.0.0';
  const isGitRepo = isGitCheckoutDir(installDir);
  const installCommand = getPlatformInstallCommand(platform);
  return {
    ok: true,
    disabled: true,
    cached: false,
    currentVersion: curVer,
    latestVersion: curVer,
    hasUpdate: false,
    isGitRepo,
    checkedAtMs: 0,
    releaseUrl: RELEASES_PAGE_URL,
    downloadUrl: '',
    releaseNotes: '',
    publishedAt: '',
    source: 'disabled',
    installCommand,
    lastError: '',
  };
}

function sanitizeZipEntryPath(rawName) {
  const norm = String(rawName || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.endsWith('/')) return null;
  if (/[\x00-\x1f\x7f]/.test(norm)) {
    throw new Error(`Unsafe control character in zip entry: ${rawName}`);
  }
  if (/^[A-Za-z]:/.test(norm)) {
    throw new Error(`Unsafe drive path in zip entry: ${rawName}`);
  }
  const parts = norm.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe zip entry path: ${rawName}`);
    }
  }
  return norm;
}

/**
 * Pure-Node PKZIP extractor with CRC32 validation, Zip-Slip rejection, and Zip-Bomb limits.
 */
export function extractZipBufferSafe(
  inputBuf,
  { maxZipBytes = MAX_ZIP_BYTES, maxTotalUncompressedBytes = MAX_UNCOMPRESSED_BYTES } = {}
) {
  const buf = Buffer.isBuffer(inputBuf) ? inputBuf : Buffer.from(inputBuf);
  if (buf.length < 22) throw new Error('Invalid ZIP archive: too small');
  if (buf.length > maxZipBytes) throw new Error(`ZIP archive exceeds max limit (${maxZipBytes} bytes)`);

  let eocdOffset = -1;
  const minEocdOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minEocdOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP archive: EOCD header not found');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: central directory out of bounds');
  }

  const rawEntries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: corrupt central directory entry');
    }
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > cdOffset + cdSize) throw new Error('Invalid ZIP entry name bounds');
    const rawName = buf.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    const cleanName = sanitizeZipEntryPath(rawName);
    if (!cleanName) continue;

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for ${cleanName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) {
      throw new Error(`Compressed entry out of bounds: ${cleanName}`);
    }

    totalUncompressed += uncompSize;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw new Error('Extracted payload exceeds maximum uncompressed size limit');
    }

    const compSlice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice, { maxOutputLength: maxTotalUncompressedBytes });
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${cleanName}`);
    }

    if (data.length !== uncompSize) {
      throw new Error(`Uncompressed size mismatch for ${cleanName}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`CRC32 checksum mismatch for ${cleanName}`);
    }
    rawEntries.push({ name: cleanName, data });
  }

  let hasRootManifest = false;
  const topSegments = new Set();
  for (const e of rawEntries) {
    if (e.name === 'plugin.json') hasRootManifest = true;
    const slash = e.name.indexOf('/');
    if (slash > 0) topSegments.add(e.name.slice(0, slash));
  }
  const stripPrefix = !hasRootManifest && topSegments.size === 1 ? `${[...topSegments][0]}/` : '';

  const files = [];
  let manifest = null;
  for (const e of rawEntries) {
    const rel = stripPrefix && e.name.startsWith(stripPrefix) ? e.name.slice(stripPrefix.length) : e.name;
    if (!rel) continue;
    const parts = rel.split('/');
    const top = parts[0];
    const base = parts[parts.length - 1];
    if (SKIP_TOP_DIRS.has(top) || SKIP_BASE_NAMES.has(base)) continue;
    if (rel === 'plugin.json') {
      try {
        manifest = JSON.parse(e.data.toString('utf8'));
      } catch {
        throw new Error('Invalid plugin.json inside update archive');
      }
    }
    files.push({ name: rel, data: e.data });
  }

  if (!manifest || manifest.name !== PLUGIN_NAME || !String(manifest.version || '').trim()) {
    throw new Error('Update archive missing valid agy-claude-style plugin.json manifest');
  }
  return { manifest, files };
}

function writeBinaryAtomic(destPath, data) {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, destPath);
  } catch (err) {
    try {
      writeFileSync(destPath, data);
    } catch {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
      throw err;
    }
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
  }
}

function getLegacyInstallDirForCleanup(env = process.env, platform = process.platform) {
  const testRoot = String(env?.AGY_CS_TEST_SYSTEM_ROOT || '').trim();
  if (testRoot) {
    return join(resolve(testRoot), platform === 'win32' ? 'LegacyLocalAppData' : 'LegacyAppSupport', PLUGIN_NAME);
  }
  if (platform === 'win32') {
    const local = env?.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
    return join(local, PLUGIN_NAME);
  }
  if (platform === 'darwin') {
    return join(os.homedir(), 'Library', 'Application Support', PLUGIN_NAME);
  }
  return join(env?.XDG_CONFIG_HOME || join(os.homedir(), '.config'), PLUGIN_NAME);
}

export function cleanupLegacyExternalArtifacts({
  installDir = '',
  stateDir = '',
  env = process.env,
  platform = process.platform,
} = {}) {
  const isSandbox = Boolean(String(env?.AGY_CS_TEST_SYSTEM_ROOT || '').trim());
  const testRoot = isSandbox ? resolve(String(env.AGY_CS_TEST_SYSTEM_ROOT).trim()) : '';
  const removed = [];

  if (!isSandbox && platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/IM', 'agy-claude-style-watcher.exe'], { stdio: 'ignore', windowsHide: true });
      removed.push('process:agy-claude-style-watcher.exe');
    } catch {}
    try {
      execFileSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgyClaudeStyle', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      removed.push('reg:Uninstall/AgyClaudeStyle');
    } catch {}
    for (const runVal of ['AGY-Claude-Style', 'AgyClaudeStyle']) {
      try {
        execFileSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', runVal, '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        removed.push(`reg:Run/${runVal}`);
      } catch {}
    }
  }

  if (platform === 'win32') {
    const shortcuts = isSandbox
      ? [
          join(testRoot, 'Startup', 'AGY-Claude-Style.lnk'),
          join(testRoot, 'StartMenu', 'Antigravity (AGY Claude Style).lnk'),
          join(testRoot, 'Desktop', 'Antigravity (AGY Claude Style).lnk'),
        ]
      : [
          env.APPDATA ? join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'AGY-Claude-Style.lnk') : '',
          env.APPDATA ? join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity', 'Antigravity (AGY Claude Style).lnk') : '',
          env.APPDATA ? join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity (AGY Claude Style).lnk') : '',
          env.USERPROFILE ? join(env.USERPROFILE, 'Desktop', 'Antigravity (AGY Claude Style).lnk') : '',
        ].filter(Boolean);
    for (const lnk of shortcuts) {
      if (lnk && existsSync(lnk)) {
        try { unlinkSync(lnk); removed.push(lnk); } catch {}
      }
    }
  } else if (platform === 'darwin') {
    const plist = isSandbox
      ? join(testRoot, 'LaunchAgents', 'io.github.0dnancy.agy-claude-style.plist')
      : join(os.homedir(), 'Library', 'LaunchAgents', 'io.github.0dnancy.agy-claude-style.plist');
    if (existsSync(plist)) {
      if (!isSandbox) {
        try { execFileSync('launchctl', ['unload', '-w', plist], { stdio: 'ignore' }); } catch {}
      }
      try { unlinkSync(plist); removed.push(plist); } catch {}
    }
    const launcherApp = isSandbox
      ? join(testRoot, 'Applications', 'Antigravity (AGY Claude Style).app')
      : join(os.homedir(), 'Applications', 'Antigravity (AGY Claude Style).app');
    if (existsSync(launcherApp)) {
      try { rmSync(launcherApp, { recursive: true, force: true }); removed.push(launcherApp); } catch {}
    }
  }

  const legacyDir = getLegacyInstallDirForCleanup(env, platform);
  if (legacyDir && existsSync(legacyDir) && (!installDir || resolve(legacyDir) !== resolve(installDir))) {
    if (stateDir) {
      const legacyCfg = join(legacyDir, 'config.json');
      const activeCfg = join(stateDir, 'config.json');
      if (existsSync(legacyCfg) && !existsSync(activeCfg)) {
        try {
          const parsed = JSON.parse(readFileSync(legacyCfg, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            delete parsed.exitOnHostClose;
            writeAtomicJson(activeCfg, parsed);
          }
        } catch {}
      }
    }
    try { rmSync(legacyDir, { recursive: true, force: true }); removed.push(legacyDir); } catch {}
  }

  if (stateDir && existsSync(stateDir)) {
    for (const oldBin of [
      'agy-claude-style-uninstaller.exe',
      'agy-claude-style-watcher.exe',
      'agy-claude-style-installer.exe',
    ]) {
      const p = join(stateDir, oldBin);
      if (existsSync(p)) {
        try { unlinkSync(p); removed.push(p); } catch {}
      }
    }
  }

  if (installDir && existsSync(installDir)) {
    for (const legacyFile of [
      'agy-claude-style-watcher.exe',
      'agy-claude-style-watcher',
      'agy-claude-style-installer.exe',
      'manifest.json',
      '.install-mode',
      '.watch.pid',
      'Antigravity (AGY Claude Style).lnk',
      'launch-antigravity.command',
      'launch.bat',
      'launch.sh',
      'watch.bat',
      'watch.sh',
      'watch-hidden.vbs',
      'remove.js',
      'remove.bat',
      'remove.sh',
      'inject.bat',
      'inject.sh',
      'autostart-on.bat',
      'autostart-off.bat',
    ]) {
      const p = join(installDir, legacyFile);
      if (existsSync(p)) {
        try { unlinkSync(p); removed.push(p); } catch {}
      }
    }
    const legacyInstallerSubdir = join(installDir, 'installer');
    if (existsSync(legacyInstallerSubdir)) {
      try { rmSync(legacyInstallerSubdir, { recursive: true, force: true }); removed.push(legacyInstallerSubdir); } catch {}
    }
  }

  return { cleaned: removed.length > 0, count: removed.length, removed };
}

export function pruneStalePluginFiles(installDir, validRelativePaths) {
  const resolvedRoot = resolve(installDir || '');
  if (!resolvedRoot || !existsSync(resolvedRoot) || isGitCheckoutDir(resolvedRoot)) {
    return { prunedCount: 0, prunedFiles: [] };
  }
  const validSet = validRelativePaths instanceof Set ? validRelativePaths : new Set(validRelativePaths || []);
  if (validSet.size === 0) return { prunedCount: 0, prunedFiles: [] };

  const prunedFiles = [];
  const walk = (absDir, relPrefix) => {
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'wallpapers' || entry.name === '.git') continue;
        walk(abs, rel);
        try {
          if (readdirSync(abs).length === 0) {
            rmSync(abs, { recursive: true, force: true });
          }
        } catch {}
      } else if (entry.isFile()) {
        if (entry.name === 'config.json') continue;
        if (!validSet.has(rel)) {
          try {
            unlinkSync(abs);
            prunedFiles.push(rel);
          } catch {}
        }
      }
    }
  };
  walk(resolvedRoot, '');
  return { prunedCount: prunedFiles.length, prunedFiles };
}

export function terminateStaleOwnedMcpHosts({
  installDir = '',
  stateDir = '',
  excludePid = process.pid,
  cdpModule = null,
} = {}) {
  const killedPids = [];
  if (!stateDir || !existsSync(stateDir)) return { killedCount: 0, killedPids };
  const resolvedInstall = installDir ? resolve(installDir) : '';
  const candidatePids = new Set();

  const hostsDir = join(stateDir, '.mcp-hosts');
  if (existsSync(hostsDir)) {
    try {
      for (const name of readdirSync(hostsDir)) {
        if (!name.endsWith('.json')) continue;
        const pid = parseInt(name.slice(0, -5), 10);
        if (Number.isInteger(pid) && pid > 0 && pid !== excludePid) {
          candidatePids.add(pid);
        }
      }
    } catch {}
  }

  const pidFile = join(stateDir, '.watch.pid');
  if (existsSync(pidFile)) {
    try {
      const pid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && pid !== excludePid) {
        candidatePids.add(pid);
      }
    } catch {}
  }

  for (const pid of candidatePids) {
    if (!isPidAlive(pid)) continue;
    let isOwnedMcpHost = false;
    try {
      if (cdpModule && typeof cdpModule.inspectProcessCommand === 'function' && typeof cdpModule.evaluateWatcherOwnership === 'function') {
        const info = cdpModule.inspectProcessCommand(pid);
        const status = resolvedInstall ? cdpModule.evaluateWatcherOwnership(info, resolvedInstall) : 'unknown';
        const cmd = String(typeof info === 'string' ? info : info?.cmd || '').toLowerCase();
        if (status === 'owned' && cmd.includes('mcp-host.js')) {
          isOwnedMcpHost = true;
        }
      }
    } catch {}
    if (!isOwnedMcpHost) continue;
    try {
      process.kill(pid, 'SIGTERM');
      killedPids.push(pid);
    } catch {}
  }

  if (killedPids.length > 0 && existsSync(pidFile)) {
    try {
      const lockPid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      if (killedPids.includes(lockPid)) {
        unlinkSync(pidFile);
      }
    } catch {}
  }

  return { killedCount: killedPids.length, killedPids };
}

export async function applyPluginUpdate() {
  return {
    ok: false,
    disabled: true,
    error: '已禁用应用内自动更新与覆盖写入，以保护本地安全改造。',
  };
}

export async function triggerHotReloadAfterUpdate({
  injectOnceFn = null,
  installDir = '',
  stateDir = '',
  cdpModule = null,
} = {}) {
  const staleRes = terminateStaleOwnedMcpHosts({
    installDir,
    stateDir,
    excludePid: process.pid,
    cdpModule,
  });

  let reinjected = false;
  if (typeof injectOnceFn === 'function') {
    try {
      await injectOnceFn();
      reinjected = true;
    } catch {}
  }

  return {
    ok: reinjected,
    lsReloaded: false,
    reinjected,
    killedStaleHosts: staleRes.killedCount,
  };
}

export async function openExternalReleaseUrl(
  rawUrl,
  { platform = process.platform, execFn = execFileAsync, spawnFn = spawn } = {}
) {
  const input = String(rawUrl || '').trim() || RELEASES_PAGE_URL;
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error('Invalid release URL');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname.toLowerCase() !== 'github.com' ||
    !parsed.pathname.startsWith(`/${REPO_OWNER}/${REPO_NAME}`)
  ) {
    throw new Error(`Disallowed release URL: ${input}`);
  }
  const safeUrl = parsed.toString();
  if (platform === 'darwin') {
    await execFn('/usr/bin/open', [safeUrl], { timeout: 5000 });
  } else if (platform === 'win32') {
    await execFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:AGY_OPEN_URL'],
      { timeout: 5000, windowsHide: true, env: { ...process.env, AGY_OPEN_URL: safeUrl } }
    );
  } else {
    const child = spawnFn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' });
    child?.on?.('error', () => {});
    child?.unref?.();
  }
  return { ok: true, url: safeUrl };
}

export function createUpdateManager({
  getCurrentVersion,
  installDir,
  platform = process.platform,
} = {}) {
  const readCurrentVer = () => {
    try {
      const v = typeof getCurrentVersion === 'function' ? getCurrentVersion() : '';
      if (v) return String(v);
    } catch {}
    return resolveInstalledVersion(installDir);
  };

  function getStatusSnapshot() {
    const curVer = readCurrentVer();
    const isGitRepo = isGitCheckoutDir(installDir);
    const installCommand = getPlatformInstallCommand(platform);
    return {
      ok: true,
      disabled: true,
      checking: false,
      updating: false,
      currentVersion: curVer,
      latestVersion: curVer,
      hasUpdate: false,
      isGitRepo,
      checkedAtMs: 0,
      releaseUrl: RELEASES_PAGE_URL,
      downloadUrl: '',
      releaseNotes: '',
      publishedAt: '',
      source: 'disabled',
      installCommand,
      lastError: '',
    };
  }

  async function check() {
    return getStatusSnapshot();
  }

  async function apply() {
    return {
      ok: false,
      disabled: true,
      error: '已禁用应用内自动更新与覆盖写入，以保护本地安全改造。',
    };
  }

  return {
    getStatusSnapshot,
    check,
    apply,
  };
}
