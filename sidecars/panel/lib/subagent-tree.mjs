// Subagent & Swarm tree LS RPC fetcher has been disabled to prevent local
// Language Server RPC calls and credential header usage.

export function normalizeChildSubagent(conv, trajSummary) {
  const meta = trajSummary?.trajectoryMetadata || {};
  const spec = meta.subagentSpec || {};
  const scriptName = String(meta.agentScript?.name || '').trim();
  const typeName = String(spec.typeName || '').toLowerCase();
  const rawRole = String(spec.role || '').trim();
  const isSwarm =
    typeName === 'worker' ||
    /^swarm\s+worker/i.test(rawRole) ||
    /^@/.test(String(conv?.annotations?.title || ''));

  const title = isSwarm
    ? scriptName || String(conv?.annotations?.title || '').trim() || 'Swarm Worker'
    : rawRole || String(conv?.annotations?.title || '').trim() || scriptName || 'Subagent';

  return {
    id: String(conv?.id || ''),
    title,
    kind: isSwarm ? 'swarm' : 'subagent',
    state: 'done',
    runState: String(conv?.state?.runState || 'RUN_STATE_IDLE').toUpperCase(),
    stepCount: Number(trajSummary?.stepCount || 0),
    createdAt: String(conv?.metadata?.createTime || meta.createdAt || trajSummary?.createdTime || ''),
  };
}

export async function fetchSubagentTree() {
  return {
    ok: true,
    available: false,
    disabled: true,
    reason: 'ls_rpc_disabled',
    running: [],
    recent: [],
    checkedAt: new Date().toISOString(),
  };
}
