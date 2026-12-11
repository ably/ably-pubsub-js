/**
 * The relay workflow part of the relay harness (uts/temporal/helpers/relay_harness.md): a stub `ably.relay.route`
 * activity that returns scripted results per route, optionally gated, and a signal recorder standing in for the source.
 */

import { randomUUID } from 'crypto';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { WorkflowTestEnv, type WorkflowRun } from './workflow-harness';

export interface RouteResult {
  status: 'checkpoint' | 'completed' | 'source-closed';
  offset: number;
  handoff: unknown;
  runId: string;
  skipped: number;
  completedRunId?: string;
}

export function routeResult(
  status: RouteResult['status'],
  offset: number,
  runId: string,
  options: { completedRunId?: string; skipped?: number; handoff?: unknown } = {},
): RouteResult {
  return {
    status,
    offset,
    handoff: options.handoff ?? null,
    runId,
    skipped: options.skipped ?? 0,
    ...(options.completedRunId ? { completedRunId: options.completedRunId } : {}),
  };
}

export type Condition = { signalled: true } | { routeDone: number };
export const signalled: Condition = { signalled: true };
export const routeDone = (index: number): Condition => ({ routeDone: index });

export interface Gated {
  gate: Condition;
  entry: ScriptEntry;
}
export type ScriptEntry = RouteResult | ApplicationFailure | Gated;

export function gated(gate: Condition, entry: ScriptEntry): Gated {
  return { gate, entry };
}

interface RelayScript {
  sourceWorkflowId: string;
  routes: ScriptEntry[][];
  /** How many entries of each route have been returned or thrown. */
  done: number[];
}

export interface RelayRun {
  relay: WorkflowRun;
  signals: any[];
  sourceWorkflowId: string;
  sourceRunId: string;
}

/** A workflow test environment with the stub relay activity, for the relay workflow and startAblyRelay tests. */
export class RelayTestEnv extends WorkflowTestEnv {
  private readonly scripts = new Map<string, RelayScript>();

  constructor() {
    super();
    this.extraActivities['ably.relay.route'] = (input: any) => this.route(input);
  }

  private async route(input: any): Promise<RouteResult> {
    const { info } = Context.current();
    const workflowId = info.workflowExecution!.workflowId;
    this.recordCall(workflowId, {
      name: 'ably.relay.route',
      input,
      isLocal: info.isLocal,
      startToCloseTimeoutMs: info.startToCloseTimeoutMs,
    });
    const script = this.scripts.get(workflowId);
    if (!script) {
      // A relay that no test scripts, such as the child of a startAblyRelay test, finds the source closed.
      return routeResult('source-closed', input.checkpoint.offset, input.checkpoint.runId);
    }
    const index: number = input.routeIndex;
    let entry = script.routes[index][script.done[index]];
    if (entry === undefined) {
      throw new Error(`route ${index} has no scripted result left`);
    }
    try {
      while ('gate' in entry) {
        await this.waitFor(script, entry.gate);
        entry = entry.entry;
      }
      if (entry instanceof ApplicationFailure) {
        throw entry;
      }
      return entry;
    } finally {
      script.done[index]++;
    }
  }

  private async waitFor(script: RelayScript, gate: Condition): Promise<void> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      if ('signalled' in gate) {
        const signals = await this.client.workflow.getHandle(script.sourceWorkflowId).query<unknown[]>('signals');
        if (signals.length > 0) {
          return;
        }
      } else if (script.done[gate.routeDone] >= script.routes[gate.routeDone].length) {
        return;
      }
      if (Date.now() > deadline) {
        throw new Error('timed out waiting for a gate');
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Starts a signal recorder as the source. */
  async startSource(): Promise<{ sourceWorkflowId: string; sourceRunId: string }> {
    const handle = await this.startWorkflow('relaySignalRecorder');
    return { sourceWorkflowId: handle.workflowId, sourceRunId: handle.firstExecutionRunId };
  }

  /**
   * Runs ablyRelayWorkflow with `input` (TMPR2a), its activity returning `results[i]` in turn for route i, and returns
   * the relay's run and the signals the source received. The source is closed afterwards.
   */
  async runRelay(
    source: { sourceWorkflowId: string; sourceRunId: string },
    input: Record<string, unknown>,
    results: ScriptEntry[][],
  ): Promise<RelayRun> {
    const relayId = `relay-${randomUUID()}`;
    this.scripts.set(relayId, {
      sourceWorkflowId: source.sourceWorkflowId,
      routes: results,
      done: results.map(() => 0),
    });
    const handle = await this.startWorkflow('ablyRelayWorkflow', [{ ...source, ...input }], {}, relayId, '2 hours');
    const relay = await this.awaitRun(handle);
    const sourceHandle = this.client.workflow.getHandle(source.sourceWorkflowId);
    let signals: any[] = [];
    try {
      signals = await sourceHandle.query<any[]>('signals');
      await sourceHandle.signal('close');
    } catch {
      // The source has already closed.
    }
    return { relay, signals, ...source };
  }

  async closeSource(sourceWorkflowId: string): Promise<void> {
    const handle = this.client.workflow.getHandle(sourceWorkflowId);
    await handle.signal('close');
    await handle.result();
  }
}
