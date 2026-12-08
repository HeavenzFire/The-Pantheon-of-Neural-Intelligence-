import {
  fingerprintState,
  type JsonValue,
  type Stage,
  type StageContext,
  type StageHandler,
  Orchestrator33,
} from './orchestrator33';

export type QuantumBackend = 'statevector-simulator' | 'qiskit-aer';
export type QuantumGate = 'h' | 'x' | 'y' | 'z' | 'rx' | 'ry' | 'rz' | 'cx' | 'cz';

export interface QuantumOperation {
  readonly gate: QuantumGate;
  readonly target: number;
  readonly control?: number;
  readonly angle?: number;
}

export interface QuantumCircuitSpec {
  readonly name?: string;
  readonly qubits: number;
  readonly operations: readonly QuantumOperation[];
}

export interface QuantumExecutionRequest {
  readonly backend?: QuantumBackend;
  readonly shots?: number;
  readonly seed?: number;
  readonly circuit: QuantumCircuitSpec;
}

export interface QuantumBridgeClientOptions {
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface QuantumJobEnvelope {
  readonly schema_version: 'heavenzfire.quantum-job-result.v1';
  readonly job_id: string;
  readonly submitted_at_ns: string;
  readonly result: { readonly [key: string]: JsonValue };
}

export interface QuantumBridgeHealth {
  readonly service: string;
  readonly simulation_ready: boolean;
  readonly hardware_ready: boolean;
  readonly backends: readonly JsonValue[];
}

type JsonRecord = { [key: string]: JsonValue };

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireInteger(value: unknown, label: string, minimum: number, maximum: number): asserts value is number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new RangeError(`${label} must be an integer from ${minimum} to ${maximum}.`);
  }
}

function validateCircuit(circuit: QuantumCircuitSpec): void {
  requireInteger(circuit.qubits, 'circuit.qubits', 1, 12);
  if (!Array.isArray(circuit.operations) || circuit.operations.length > 256) {
    throw new RangeError('circuit.operations must contain at most 256 gates.');
  }
  if (circuit.name !== undefined && (typeof circuit.name !== 'string' || !circuit.name.trim() || circuit.name.length > 80)) {
    throw new TypeError('circuit.name must be a non-empty string of at most 80 characters.');
  }
  const single = new Set<QuantumGate>(['h', 'x', 'y', 'z', 'rx', 'ry', 'rz']);
  const two = new Set<QuantumGate>(['cx', 'cz']);
  for (const [index, operation] of circuit.operations.entries()) {
    const gate = operation.gate;
    requireInteger(operation.target, `operation ${index} target`, 0, circuit.qubits - 1);
    if (single.has(gate)) {
      if (gate === 'rx' || gate === 'ry' || gate === 'rz') {
        if (typeof operation.angle !== 'number' || !Number.isFinite(operation.angle)) {
          throw new TypeError(`operation ${index} requires a finite rotation angle.`);
        }
      }
    } else if (two.has(gate)) {
      requireInteger(operation.control, `operation ${index} control`, 0, circuit.qubits - 1);
      if (operation.control === operation.target) throw new RangeError(`operation ${index} cannot control and target the same qubit.`);
    } else {
      throw new TypeError(`operation ${index} uses an unsupported gate.`);
    }
  }
}

function validateRequest(request: QuantumExecutionRequest): Required<Pick<QuantumExecutionRequest, 'backend' | 'shots' | 'seed'>> & QuantumExecutionRequest {
  const backend = request.backend ?? 'statevector-simulator';
  if (backend !== 'statevector-simulator' && backend !== 'qiskit-aer') {
    throw new TypeError('quantum backend is not allowed.');
  }
  const shots = request.shots ?? 10_000;
  const seed = request.seed ?? 144;
  requireInteger(shots, 'shots', 1, 100_000);
  requireInteger(seed, 'seed', 0, 0xffff_ffff);
  validateCircuit(request.circuit);
  return { ...request, backend, shots, seed };
}

export class QuantumBridgeClient {
  private readonly baseUrl: URL;
  private readonly bearerToken: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: QuantumBridgeClientOptions) {
    const url = new URL(options.baseUrl);
    if (
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash ||
      (url.pathname !== '/' && url.pathname !== '')
    ) {
      throw new TypeError('Quantum bridge must use an HTTP loopback URL without credentials, query, or fragment.');
    }
    if (!/^[A-Za-z0-9._~-]{32,512}$/.test(options.bearerToken)) {
      throw new TypeError('Quantum bridge bearer token must contain 32 to 512 URL-safe characters.');
    }
    const timeoutMs = options.timeoutMs ?? 60_000;
    requireInteger(timeoutMs, 'timeoutMs', 100, 120_000);
    this.baseUrl = url;
    this.bearerToken = options.bearerToken;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(new URL(path, this.baseUrl), {
        ...init,
        signal: controller.signal,
        redirect: 'error',
        headers: {
          authorization: 'Bearer ' + this.bearerToken,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
      });
      if (!response.ok) throw new Error(`quantum_bridge_http_${response.status}`);
      return await response.json();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new Error('quantum_bridge_timeout');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async health(): Promise<QuantumBridgeHealth> {
    const payload = await this.request('/api/quantum/health');
    if (!isRecord(payload) || payload.ok !== true || !isRecord(payload.quantum)) {
      throw new Error('quantum_bridge_health_response_invalid');
    }
    const health = payload.quantum;
    if (typeof health.simulation_ready !== 'boolean' || typeof health.hardware_ready !== 'boolean' ||
        typeof health.service !== 'string' || !Array.isArray(health.backends)) {
      throw new Error('quantum_bridge_health_contract_invalid');
    }
    return health as unknown as QuantumBridgeHealth;
  }

  async execute(request: QuantumExecutionRequest): Promise<QuantumJobEnvelope> {
    const validated = validateRequest(request);
    const payload = await this.request('/api/quantum/execute', {
      method: 'POST',
      body: JSON.stringify(validated),
    });
    if (!isRecord(payload) || payload.schema_version !== 'heavenzfire.quantum-job-result.v1' ||
        typeof payload.job_id !== 'string' || typeof payload.submitted_at_ns !== 'string' ||
        !isRecord(payload.result)) {
      throw new Error('quantum_bridge_job_response_invalid');
    }
    const result = payload.result;
    if (result.backend_name !== validated.backend || result.hardware_execution !== false ||
        result.shots !== validated.shots || !isRecord(result.counts) ||
        !/^[a-f0-9]{64}$/i.test(String(result.artifact_sha256 || ''))) {
      throw new Error('quantum_bridge_result_contract_invalid');
    }
    let countTotal = 0;
    for (const count of Object.values(result.counts)) {
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
        throw new Error('quantum_bridge_counts_invalid');
      }
      countTotal += count;
    }
    if (countTotal !== validated.shots) throw new Error('quantum_bridge_shot_conservation_failed');
    return payload as unknown as QuantumJobEnvelope;
  }
}

export function createQuantumBridgeClientFromEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): QuantumBridgeClient {
  const bearerToken = env.HF_ORCHESTRATOR_BEARER_TOKEN;
  if (!bearerToken) {
    throw new Error('HF_ORCHESTRATOR_BEARER_TOKEN is required in the Orchestrator-33 server process.');
  }
  return new QuantumBridgeClient({
    baseUrl: env.HF_UNIFIED_FIELD_ORCHESTRATOR_URL ?? 'http://127.0.0.1:18797',
    bearerToken,
  });
}

export function verifyQuantumJobResult(value: JsonValue): JsonValue {
  const envelope = isRecord(value) ? value : null;
  const result = envelope && isRecord(envelope.result) ? envelope.result : null;
  if (!envelope || envelope.schema_version !== 'heavenzfire.quantum-job-result.v1' || !result) {
    return { passed: false, reason: 'invalid_quantum_job_envelope' };
  }
  const unsigned: JsonRecord = { ...result };
  const claimedArtifactHash = unsigned.artifact_sha256;
  delete unsigned.artifact_sha256;
  const artifactHashMatches = typeof claimedArtifactHash === 'string' &&
    /^[a-f0-9]{64}$/i.test(claimedArtifactHash) &&
    fingerprintState(unsigned) === claimedArtifactHash;

  const circuit = result.circuit;
  const claimedCircuitHash = result.circuit_sha256;
  const circuitHashMatches = isRecord(circuit) && typeof claimedCircuitHash === 'string' &&
    /^[a-f0-9]{64}$/i.test(claimedCircuitHash) &&
    fingerprintState(circuit) === claimedCircuitHash;

  const counts = result.counts;
  const shots = result.shots;
  let countTotal = 0;
  let countsValid = isRecord(counts);
  if (isRecord(counts)) {
    for (const count of Object.values(counts)) {
      if (!Number.isSafeInteger(count) || (count as number) < 0) countsValid = false;
      else countTotal += count as number;
    }
  }
  const shotConservation = typeof shots === 'number' && Number.isSafeInteger(shots) && countTotal === shots;
  const simulatorOnly = result.hardware_execution === false &&
    (result.backend_name === 'statevector-simulator' || result.backend_name === 'qiskit-aer');
  const checks = {
    artifactHashMatches,
    circuitHashMatches,
    countsValid,
    shotConservation,
    simulatorOnly,
  };
  return {
    passed: Object.values(checks).every(Boolean),
    checks,
    backend: String(result.backend_name ?? 'unknown'),
    shots: typeof shots === 'number' && Number.isSafeInteger(shots) ? shots : null,
    artifactSha256: typeof claimedArtifactHash === 'string' ? claimedArtifactHash : null,
    scope: 'Canonical record integrity, circuit fingerprint, shot conservation, and simulator identity; not a physical-QPU or semantic-correctness certification.',
  };
}

export function createQuantumExecutionHandler(client: QuantumBridgeClient): StageHandler {
  return async (context: StageContext): Promise<JsonValue> => {
    if (!isRecord(context.input)) throw new TypeError('Orchestrator input must contain a quantum request object.');
    const request = isRecord(context.input.quantum) ? context.input.quantum : context.input;
    return await client.execute(request as unknown as QuantumExecutionRequest) as unknown as JsonValue;
  };
}

export function createQuantumVerificationHandler(): StageHandler {
  return (context: StageContext): JsonValue => verifyQuantumJobResult(context.previousOutput);
}

export function registerQuantumBridgeNodes(
  orchestrator: Orchestrator33,
  client: QuantumBridgeClient,
  nodeIds: { readonly execution?: number; readonly verification?: number } = {},
): void {
  const executionId = nodeIds.execution ?? 13;
  const verificationId = nodeIds.verification ?? 21;
  if (executionId === verificationId) throw new RangeError('Quantum execution and verification nodes must use different slots.');
  if (orchestrator.hasNode(executionId) || orchestrator.hasNode(verificationId)) {
    throw new Error('A requested Orchestrator-33 quantum node slot is already registered.');
  }
  orchestrator.registerNode({
    id: executionId,
    role: 'quantum-execution',
    handler: createQuantumExecutionHandler(client),
  });
  orchestrator.registerNode({
    id: verificationId,
    role: 'quantum-verification',
    handler: createQuantumVerificationHandler(),
  });
}

export function createQuantumBridgeFlow(): readonly Stage[] {
  return Object.freeze([
    Object.freeze({ name: 'quantum-circuit-execution', role: 'quantum-execution' }),
    Object.freeze({ name: 'quantum-result-verification', role: 'quantum-verification' }),
  ]);
}
