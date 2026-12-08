import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createQuantumBridgeClientFromEnvironment,
  createQuantumBridgeFlow,
  QuantumBridgeClient,
  registerQuantumBridgeNodes,
  verifyQuantumJobResult,
} from './quantumBridgeAdapter';
import { fingerprintState, Orchestrator33, type JsonValue } from './orchestrator33';

const TOKEN = 't'.repeat(48);
const BELL_REQUEST = {
  backend: 'qiskit-aer' as const,
  shots: 1024,
  seed: 144,
  circuit: {
    name: 'bell-phi-plus',
    qubits: 2,
    operations: [
      { gate: 'h' as const, target: 0 },
      { gate: 'cx' as const, control: 0, target: 1 },
    ],
  },
};

function makeJobEnvelope(): JsonValue {
  const circuit = {
    name: 'bell-phi-plus',
    num_qubits: 2,
    operations: [
      { gate: 'H', target: 0 },
      { gate: 'CX', control: 0, target: 1 },
    ],
  };
  const result: Record<string, JsonValue> = {
    schema: 'heavenzfire.quantum-execution.v1',
    backend_name: 'qiskit-aer',
    backend_id: 'qiskit-aer:aer_simulator',
    backend_version: '0.17.1',
    execution_kind: 'SIMULATION',
    hardware_execution: false,
    shots: 1024,
    seed: 144,
    circuit,
    circuit_sha256: fingerprintState(circuit),
    counts: { '00': 512, '11': 512 },
    probabilities: { '00': 0.5, '11': 0.5 },
    statevector: null,
    statevector_available: false,
    state_norm: null,
    circuit_id: 'a'.repeat(64),
    transpiled_depth: 2,
    execution_time_ns: 125000,
  };
  result.artifact_sha256 = fingerprintState(result);
  return {
    schema_version: 'heavenzfire.quantum-job-result.v1',
    job_id: 'job-test-001',
    submitted_at_ns: '1796700109336279200',
    result,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('client accepts only authenticated loopback bridge URLs', () => {
  assert.throws(() => new QuantumBridgeClient({ baseUrl: 'https://example.com', bearerToken: TOKEN }), /loopback/);
  assert.throws(() => new QuantumBridgeClient({ baseUrl: 'http://127.0.0.1:18797', bearerToken: 'short' }), /bearer token/);
  assert.doesNotThrow(() => new QuantumBridgeClient({ baseUrl: 'http://127.0.0.1:18797', bearerToken: TOKEN }));
});

test('environment factory reads server-side token without exposing it to browser code', () => {
  assert.throws(
    () => createQuantumBridgeClientFromEnvironment({}),
    /HF_ORCHESTRATOR_BEARER_TOKEN is required/,
  );
  assert.doesNotThrow(() => createQuantumBridgeClientFromEnvironment({
    HF_ORCHESTRATOR_BEARER_TOKEN: TOKEN,
    HF_UNIFIED_FIELD_ORCHESTRATOR_URL: 'http://127.0.0.1:18797',
  }));
});

test('health request returns simulator availability and does not claim hardware', async () => {
  let requestedUrl = '';
  let authorization = '';
  const client = new QuantumBridgeClient({
    baseUrl: 'http://127.0.0.1:18797',
    bearerToken: TOKEN,
    fetchImpl: async (input, init) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get('authorization') ?? '';
      return jsonResponse({
        ok: true,
        quantum: {
          service: 'unifiedfield-quantum-bridge',
          simulation_ready: true,
          hardware_ready: false,
          backends: [],
        },
      });
    },
  });
  const health = await client.health();
  assert.equal(requestedUrl, 'http://127.0.0.1:18797/api/quantum/health');
  assert.equal(authorization, 'Bearer ' + TOKEN);
  assert.equal(health.simulation_ready, true);
  assert.equal(health.hardware_ready, false);
});

test('execute validates input, calls the selected provider and checks shot conservation', async () => {
  let posted: Record<string, unknown> | null = null;
  const client = new QuantumBridgeClient({
    baseUrl: 'http://127.0.0.1:18797',
    bearerToken: TOKEN,
    fetchImpl: async (_input, init) => {
      posted = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(makeJobEnvelope());
    },
  });
  const envelope = await client.execute(BELL_REQUEST);
  assert.equal((posted as Record<string, unknown>).backend, 'qiskit-aer');
  assert.equal(envelope.result.backend_name, 'qiskit-aer');
  assert.equal(envelope.result.hardware_execution, false);
  assert.equal(Object.values(envelope.result.counts as Record<string, number>).reduce((a, b) => a + b, 0), 1024);
});

test('invalid circuits are rejected before any network request', async () => {
  let calls = 0;
  const client = new QuantumBridgeClient({
    baseUrl: 'http://127.0.0.1:18797',
    bearerToken: TOKEN,
    fetchImpl: async () => { calls += 1; return jsonResponse({}); },
  });
  await assert.rejects(
    client.execute({ ...BELL_REQUEST, circuit: { ...BELL_REQUEST.circuit, qubits: 13 } }),
    /qubits/,
  );
  await assert.rejects(
    client.execute({ ...BELL_REQUEST, shots: 100001 }),
    /shots/,
  );
  assert.equal(calls, 0);
});

test('result verifier checks artifact hash, circuit hash, shot conservation and simulator identity', () => {
  const envelope = makeJobEnvelope();
  const verification = verifyQuantumJobResult(envelope) as {
    passed: boolean;
    checks: Record<string, boolean>;
  };
  assert.equal(verification.passed, true);
  assert.ok(Object.values(verification.checks).every(Boolean));

  const tampered = structuredClone(envelope) as {
    result: Record<string, JsonValue>;
  };
  tampered.result.counts = { '00': 1024 };
  const rejected = verifyQuantumJobResult(tampered) as {
    passed: boolean;
    checks: Record<string, boolean>;
  };
  assert.equal(rejected.passed, false);
  assert.equal(rejected.checks.artifactHashMatches, false);
});

test('Orchestrator-33 registers execution and verification slots as a connected flow', async () => {
  const client = new QuantumBridgeClient({
    baseUrl: 'http://127.0.0.1:18797',
    bearerToken: TOKEN,
    fetchImpl: async (_input, init) => {
      if (init?.method === 'POST') return jsonResponse(makeJobEnvelope());
      return jsonResponse({
        ok: true,
        quantum: {
          service: 'unifiedfield-quantum-bridge',
          simulation_ready: true,
          hardware_ready: false,
          backends: [],
        },
      });
    },
  });
  const orchestrator = new Orchestrator33();
  registerQuantumBridgeNodes(orchestrator, client);
  assert.deepEqual(orchestrator.getStatus(), {
    configuredSlots: 2,
    healthySlots: 2,
    totalSlots: 33,
  });
  const result = await orchestrator.execute(
    { taskId: 'pantheon-quantum-001', input: BELL_REQUEST as unknown as JsonValue },
    createQuantumBridgeFlow(),
  );
  assert.equal(result.completedStages, 2);
  assert.equal((result.output as { passed: boolean }).passed, true);
});

test('registration refuses to overwrite an existing Orchestrator-33 slot', () => {
  const orchestrator = new Orchestrator33();
  orchestrator.registerNode({ id: 13, role: 'existing', handler: () => ({ existing: true }) });
  const client = new QuantumBridgeClient({
    baseUrl: 'http://127.0.0.1:18797',
    bearerToken: TOKEN,
    fetchImpl: async () => jsonResponse({}),
  });
  assert.throws(() => registerQuantumBridgeNodes(orchestrator, client), /already registered/);
});
