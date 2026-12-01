// Language Server discovery & loopback RPC have been disabled to prevent
// process scanning, credential reading, and unauthorized local LS RPC calls.
// All exports are preserved as safe no-op stubs for module compatibility.

export function httpLogPorts() {
  return [];
}

export async function readLogTail() {
  return '';
}

export function parseWindowsNetstat() {
  return { ports: new Map(), rejectedPids: new Set() };
}

export function parsePs() {
  return [];
}

export function parseLsof() {
  return new Map();
}

export function parseProcNet() {
  return [];
}

export function probeLoopbackPort() {
  return Promise.resolve(false);
}

export async function discoverWindowsPorts() {
  return new Map();
}

export async function discoverLsProcesses() {
  return [];
}

export async function resolveDaemonCredential() {
  return null;
}

export function lsLogCandidates() {
  return [];
}

export async function discoverLiveLsEndpoint() {
  return null;
}

export function resetLsDiscoveryCache() {}

export async function resolveCachedLsEndpoint() {
  return null;
}

export async function callLsRpcWithRecovery() {
  return { ok: false, reason: 'ls_rpc_disabled', lost: false };
}
