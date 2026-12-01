import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchSubagentTree, normalizeChildSubagent } from '../sidecars/panel/lib/subagent-tree.mjs';

test('normalizeChildSubagent classifies Swarm workers and subagents cleanly', () => {
  const swarmChild = normalizeChildSubagent(
    {
      id: 'child-1',
      state: { runState: 'RUN_STATE_RUNNING' },
      annotations: { title: '@reviewer' },
    },
    {
      stepCount: 7,
      trajectoryMetadata: {
        subagentSpec: { typeName: 'worker', role: 'Swarm Worker (reviewer)' },
        agentScript: { name: 'reviewer' },
      },
    }
  );
  assert.equal(swarmChild.kind, 'swarm');
  assert.equal(swarmChild.stepCount, 7);

  const subChild = normalizeChildSubagent(
    {
      id: 'child-2',
      state: { runState: 'RUN_STATE_IDLE' },
    },
    {
      stepCount: 4,
      status: 'COMPLETED',
      trajectoryMetadata: {
        subagentSpec: { typeName: 'research', role: 'Codebase Researcher' },
      },
    }
  );
  assert.equal(subChild.kind, 'subagent');
  assert.equal(subChild.title, 'Codebase Researcher');
  assert.equal(subChild.state, 'done');
});

test('fetchSubagentTree is disabled in safe edition and performs zero LS RPC calls', async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return { ok: true, async json() { return {}; } };
  };

  const tree = await fetchSubagentTree({ fetchFn: fakeFetch });
  assert.equal(tree.ok, true);
  assert.equal(tree.available, false);
  assert.equal(tree.disabled, true);
  assert.equal(tree.reason, 'ls_rpc_disabled');
  assert.deepEqual(tree.running, []);
  assert.deepEqual(tree.recent, []);
  assert.equal(calls, 0);
});
