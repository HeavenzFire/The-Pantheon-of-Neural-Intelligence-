import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fingerprintState,
  ORCHESTRATOR_33_NODE_COUNT,
  Orchestrator33,
} from './orchestrator33';

test('canonical state fingerprints ignore object key insertion order', () => {
  assert.equal(
    fingerprintState({ z: 1, a: { y: true, x: null } }),
    fingerprintState({ a: { x: null, y: true }, z: 1 }),
  );
});

test('control plane exposes 33 logical slots without claiming they are active workers', () => {
  const orchestrator = new Orchestrator33();
  assert.equal(ORCHESTRATOR_33_NODE_COUNT, 33);
  assert.deepEqual(orchestrator.getStatus(), {
    configuredSlots: 0,
    healthySlots: 0,
    totalSlots: 33,
  });
});

test('executes a verified role flow and returns its immutable input fingerprint', async () => {
  const orchestrator = new Orchestrator33();
  orchestrator.registerNode({
    id: 1,
    role: 'forensics',
    handler: ({ input }) => ({ verified: true, source: input }),
  });
  orchestrator.registerNode({
    id: 2,
    role: 'compiler',
    handler: ({ previousOutput }) => ({ compiled: previousOutput }),
  });

  const result = await orchestrator.execute(
    { taskId: 'pantheon-test-001', input: { prompt: 'inspect state' } },
    [
      { name: 'verify-input', role: 'forensics' },
      { name: 'compile-result', role: 'compiler' },
    ],
  );

  assert.equal(result.completedStages, 2);
  assert.equal(result.inputFingerprint, fingerprintState({ prompt: 'inspect state' }));
  assert.deepEqual(result.output, {
    compiled: { verified: true, source: { prompt: 'inspect state' } },
  });
  assert.equal(result.events.filter((event) => event.outcome === 'succeeded').length, 2);
});

test('bounded failover retries a failed role on another registered healthy node', async () => {
  const orchestrator = new Orchestrator33({ maxAttemptsPerStage: 2 });
  orchestrator.registerNode({
    id: 1,
    role: 'worker',
    handler: () => { throw new Error('simulated worker failure'); },
  });
  orchestrator.registerNode({
    id: 2,
    role: 'worker',
    handler: () => ({ recovered: true }),
  });

  const result = await orchestrator.execute(
    { taskId: 'pantheon-failover-001', input: { value: 7 } },
    [{ name: 'recoverable-stage', role: 'worker' }],
  );

  assert.deepEqual(result.output, { recovered: true });
  assert.ok(result.events.some((event) => event.outcome === 'failed'));
  assert.ok(result.events.some((event) => event.outcome === 'rerouted'));
  assert.equal(result.events.filter((event) => event.outcome === 'started').length, 2);
});

test('fails closed when a flow role has no healthy registered node', async () => {
  const orchestrator = new Orchestrator33();
  await assert.rejects(
    orchestrator.execute(
      { taskId: 'pantheon-no-worker-001', input: {} },
      [{ name: 'missing-role-stage', role: 'not-registered' }],
    ),
    /No healthy registered node/,
  );
});
