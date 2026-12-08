import { createHash } from 'node:crypto';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type NodeHealth = 'healthy' | 'degraded' | 'offline';

export interface TaskEnvelope {
  readonly taskId: string;
  readonly input: JsonValue;
  readonly createdAt?: string;
}

export interface Stage {
  readonly name: string;
  readonly role: string;
}

export interface StageContext {
  readonly taskId: string;
  readonly stage: Stage;
  readonly stageIndex: number;
  readonly attempt: number;
  readonly input: JsonValue;
  readonly previousOutput: JsonValue;
  readonly inputFingerprint: string;
}

export type StageHandler = (context: StageContext) => Promise<JsonValue> | JsonValue;

export interface NodeRegistration {
  readonly id: number;
  readonly role: string;
  readonly handler: StageHandler;
}

export interface ExecutionEvent {
  readonly sequence: number;
  readonly taskId: string;
  readonly stage: string;
  readonly nodeId: number | null;
  readonly attempt: number;
  readonly outcome: 'started' | 'succeeded' | 'failed' | 'rerouted';
  readonly detail?: string;
}

export interface ExecutionResult {
  readonly taskId: string;
  readonly inputFingerprint: string;
  readonly output: JsonValue;
  readonly completedStages: number;
  readonly events: readonly ExecutionEvent[];
}

export interface OrchestratorOptions {
  /** Maximum total attempts per stage, including the first attempt. */
  readonly maxAttemptsPerStage?: number;
  /** Optional observer for durable audit integration. The caller owns persistence. */
  readonly onEvent?: (event: ExecutionEvent) => void;
}

const NODE_COUNT = 33;

function canonicalize(value: JsonValue, seen = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JSON numbers must be finite.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Cyclic task payloads are not supported.');
    seen.add(value);
    const result = '[' + value.map((item) => canonicalize(item, seen)).join(',') + ']';
    seen.delete(value);
    return result;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) throw new TypeError('Cyclic task payloads are not supported.');
    seen.add(value);
    const record = value as { [key: string]: JsonValue };
    const keys = Object.keys(record).sort();
    const result = '{' + keys.map((key) =>
      JSON.stringify(key) + ':' + canonicalize(record[key], seen)
    ).join(',') + '}';
    seen.delete(value);
    return result;
  }
  throw new TypeError('Task payloads must contain JSON-compatible values only.');
}

export function fingerprintState(value: JsonValue): string {
  return createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}

function deepFreeze<T extends JsonValue>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * Orchestrator-33 control-plane adapter.
 *
 * The 33 slots are logical execution slots, not 33 running agents. A slot only
 * becomes executable after a handler is explicitly registered for its role.
 * This class provides bounded failover; it cannot guarantee that handlers are
 * deterministic, that a model is available, or that failures are self-healed.
 */
export class Orchestrator33 {
  private readonly registrations = new Map<number, NodeRegistration>();
  private readonly health = new Map<number, NodeHealth>();
  private readonly maxAttempts: number;
  private readonly onEvent?: (event: ExecutionEvent) => void;
  private eventSequence = 0;

  constructor(options: OrchestratorOptions = {}) {
    this.maxAttempts = Math.max(1, Math.min(33, Math.floor(options.maxAttemptsPerStage ?? 3)));
    this.onEvent = options.onEvent;
    for (let id = 1; id <= NODE_COUNT; id += 1) this.health.set(id, 'offline');
  }

  registerNode(registration: NodeRegistration): void {
    if (!Number.isInteger(registration.id) || registration.id < 1 || registration.id > NODE_COUNT) {
      throw new RangeError(`Node id must be an integer from 1 to ${NODE_COUNT}.`);
    }
    if (!registration.role.trim()) throw new TypeError('Node role must be non-empty.');
    if (typeof registration.handler !== 'function') throw new TypeError('Node handler must be a function.');
    this.registrations.set(registration.id, Object.freeze({ ...registration }));
    this.health.set(registration.id, 'healthy');
  }

  hasNode(id: number): boolean {
    return this.registrations.has(id);
  }

  setNodeHealth(id: number, status: NodeHealth): void {
    if (!Number.isInteger(id) || id < 1 || id > NODE_COUNT) {
      throw new RangeError(`Node id must be an integer from 1 to ${NODE_COUNT}.`);
    }
    this.health.set(id, status);
  }

  getStatus(): { readonly configuredSlots: number; readonly healthySlots: number; readonly totalSlots: number } {
    let healthySlots = 0;
    for (const [id, registration] of this.registrations) {
      if (registration && this.health.get(id) === 'healthy') healthySlots += 1;
    }
    return Object.freeze({
      configuredSlots: this.registrations.size,
      healthySlots,
      totalSlots: NODE_COUNT,
    });
  }

  async execute(envelope: TaskEnvelope, flow: readonly Stage[]): Promise<ExecutionResult> {
    if (!envelope.taskId.trim()) throw new TypeError('taskId must be non-empty.');
    if (flow.length === 0) throw new TypeError('A flow must contain at least one stage.');

    const input = deepFreeze(structuredClone(envelope.input));
    const inputFingerprint = fingerprintState(input);
    let previousOutput: JsonValue = input;
    const events: ExecutionEvent[] = [];

    const emit = (event: Omit<ExecutionEvent, 'sequence'>): void => {
      const complete = Object.freeze({ ...event, sequence: ++this.eventSequence });
      events.push(complete);
      this.onEvent?.(complete);
    };

    for (let stageIndex = 0; stageIndex < flow.length; stageIndex += 1) {
      const stage = flow[stageIndex];
      if (!stage.name.trim() || !stage.role.trim()) {
        throw new TypeError('Every flow stage requires a name and role.');
      }

      const candidates = [...this.registrations.values()]
        .filter((node) => node.role === stage.role && this.health.get(node.id) === 'healthy')
        .sort((a, b) => a.id - b.id);

      if (candidates.length === 0) {
        throw new Error(`No healthy registered node is available for role "${stage.role}".`);
      }

      const routeKey = fingerprintState({
        taskId: envelope.taskId,
        stageIndex,
        role: stage.role,
      });
      const startIndex = Number.parseInt(routeKey.slice(0, 8), 16) % candidates.length;
      let stageSucceeded = false;
      let lastError: unknown;

      for (let attempt = 1; attempt <= Math.min(this.maxAttempts, candidates.length); attempt += 1) {
        const node = candidates[(startIndex + attempt - 1) % candidates.length];
        emit({ taskId: envelope.taskId, stage: stage.name, nodeId: node.id, attempt, outcome: 'started' });

        try {
          const output = await node.handler(Object.freeze({
            taskId: envelope.taskId,
            stage,
            stageIndex,
            attempt,
            input,
            previousOutput: deepFreeze(structuredClone(previousOutput)),
            inputFingerprint,
          }));
          const canonicalOutput = canonicalize(output);
          previousOutput = deepFreeze(JSON.parse(canonicalOutput) as JsonValue);
          emit({ taskId: envelope.taskId, stage: stage.name, nodeId: node.id, attempt, outcome: 'succeeded' });
          stageSucceeded = true;
          break;
        } catch (error) {
          lastError = error;
          const detail = error instanceof Error ? error.message : String(error);
          emit({ taskId: envelope.taskId, stage: stage.name, nodeId: node.id, attempt, outcome: 'failed', detail });
          if (attempt < Math.min(this.maxAttempts, candidates.length)) {
            emit({
              taskId: envelope.taskId,
              stage: stage.name,
              nodeId: node.id,
              attempt,
              outcome: 'rerouted',
              detail: 'Retrying on the next healthy registered node for this role.',
            });
          }
        }
      }

      if (!stageSucceeded) {
        const reason = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown failure');
        throw new Error(`Stage "${stage.name}" failed after bounded failover: ${reason}`);
      }
    }

    return Object.freeze({
      taskId: envelope.taskId,
      inputFingerprint,
      output: previousOutput,
      completedStages: flow.length,
      events: Object.freeze(events),
    });
  }
}

export const ORCHESTRATOR_33_NODE_COUNT = NODE_COUNT;
