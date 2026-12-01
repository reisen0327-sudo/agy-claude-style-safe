// Quota tracking and remote/local Language Server quota RPC calls have been disabled
// to avoid triggering risk-control checks. All exports are preserved as safe stubs.

export function formatLocalDate(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatResetCountdown() {
  return '';
}

export function extractAccountInfo() {
  return { accountKey: 'default', accountLabel: '' };
}

export function getLatestLocalActivityMs() {
  return 0;
}

export function extractWeeklyPools() {
  return [];
}

export function createEmptyStore() {
  return { version: 2, days: {} };
}

export function recordQuotaSample(store) {
  const target = store && typeof store === 'object' && store.days ? store : createEmptyStore();
  return { store: target, changed: false };
}

export function buildDisabledQuotaSummary(nowMs = Date.now()) {
  return {
    available: false,
    disabled: true,
    reason: 'quota_disabled',
    date: formatLocalDate(nowMs),
    accountKey: 'default',
    accountLabel: '',
    localOnly: true,
    pools: [],
    totalConsumedPct: 0,
    maxConsumedPct: 0,
    byDate: {},
  };
}

export function summarizeWeeklyQuota(_store, _livePools = [], nowMs = Date.now()) {
  return buildDisabledQuotaSummary(nowMs);
}

export async function fetchLiveQuotaFromLs() {
  return null;
}

export async function fetchLiveUserAccountFromLs() {
  return { accountKey: 'default', accountLabel: '' };
}

export function createQuotaTracker() {
  async function sampleNow() {
    return buildDisabledQuotaSummary(Date.now());
  }

  function getSummary(nowMs = Date.now()) {
    return buildDisabledQuotaSummary(nowMs);
  }

  return { sampleNow, getSummary };
}
