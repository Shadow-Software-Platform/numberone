import childProcess, {
  ChildProcess,
  SpawnSyncReturns
} from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import util from 'node:util';
import {
  removeHarnessPresence,
  writeHarnessPresence
} from '../bridge/presence.js';
import { maybeAutoPushToRemoteBridge } from '../bridge/remote-bridge-sync.js';
import { syncBridgeLiveFeedFiles } from '../bridge/stream-bridge.js';
import { ReplayEngine } from '../core/replay-engine.js';
import { StreamStore } from '../core/stream-store.js';
import { AgentKind, StreamEvent } from '../core/types.js';
import { redactSecrets } from '../utils/redactor.js';
import {
  buildEnrichedSubprocessEnv,
  buildEnrichmentMeta,
  buildSubprocessEnrichment,
  findNumberOneWorkspaceRoot,
  getDefaultMaxSubprocessDepth,
  isSubprocessInterceptorBypassed,
  materializeEnrichmentBundle,
  resolveInheritedLineage,
  resolveSubprocessPreloadPath,
  sanitizeStreamIdentifier
} from './subprocess-bridge.js';

export interface SubprocessInterceptorOptions {
  /** Explicit workspace root (defaults to auto-discovering `.numberone/` from child `cwd` or `N1_WORKSPACE`). */
  workspaceRoot?: string;
  /** Harness identifier stamped on captured agent/task-stream events. */
  harness?: string;
  /** Default agent kind assigned to intercepted subprocesses (default `'subprocess'`). */
  defaultAgentKind?: AgentKind;
  /** Enrich spawned child `env` + materialize `.numberone/bridge/context/` bundle (default true). */
  enrich?: boolean;
  /** Propagate preload hook via `NODE_OPTIONS` into grandchildren (default true). */
  propagateInterception?: boolean;
  /** Maximum recursive subprocess depth to intercept before passing through (default 8). */
  maxDepth?: number;
  /** Automatically trigger best-effort non-blocking remote Bridge push on subprocess completion (default true when remote configured). */
  pushToBridge?: boolean;
  /** Optional command basenames to skip intercepting (in addition to `N1_INTERNAL_SPAWN=1`). */
  ignoreCommands?: string[];
  /** Optional observer callback invoked whenever a subprocess is intercepted. */
  onIntercept?: (info: {
    command: string;
    workspaceRoot: string;
    agentId: string;
    taskStreamId: string;
    startEvent: StreamEvent;
  }) => void;
}

export interface SubprocessInterceptorHandle {
  active: boolean;
  interceptedCount: number;
  uninstall: () => void;
}

type AnyFn = (...args: unknown[]) => unknown;

interface ActiveInterceptorContext {
  store: StreamStore;
  replayEngine: ReplayEngine;
  workspaceRoot: string;
  commandText: string;
  cwd: string;
  harness: string;
  sessionId: string;
  agentId: string;
  agentName: string;
  agentRole: string;
  agentKind: AgentKind;
  parentAgentId?: string;
  rootAgentId: string;
  taskStreamId: string;
  taskTitle: string;
  parentTaskStreamId?: string;
  rootTaskStreamId: string;
  presenceClientId: string;
  startEvent: StreamEvent;
  startedAt: number;
  enrichedEnv: NodeJS.ProcessEnv;
  baseTags: string[];
  enrichmentMeta?: ReturnType<typeof buildEnrichmentMeta>;
  startPushPromise?: Promise<unknown>;
}

let activeUninstall: (() => void) | null = null;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function resolveCwdFromOptions(opts: Record<string, unknown> | undefined): string {
  const rawCwd = opts?.cwd;
  if (typeof rawCwd === 'string' && rawCwd.trim()) {
    return path.resolve(rawCwd);
  }
  if (rawCwd instanceof URL) {
    try {
      return path.resolve(rawCwd.pathname);
    } catch {
      return process.cwd();
    }
  }
  return process.cwd();
}

function formatCommandDisplay(command: string, args?: readonly string[]): string {
  const parts = args && args.length > 0 ? [command, ...args] : [command];
  return redactSecrets(parts.join(' ')).slice(0, 400);
}

/**
 * Installs a transparent, re-entrancy-safe, zero-interference Node.js `child_process`
 * interceptor (`spawn`, `exec`, `execFile`, `fork`, `spawnSync`, `execSync`, `execFileSync` +
 * `util.promisify` hooks + `module.syncBuiltinESMExports()`).
 *
 * Whenever the host harness spawns ANY subprocess inside an initialized Number One workspace:
 *  1. Builds & materializes a Number One enrichment bundle (`.numberone/bridge/context/<taskId>.{json,md}`)
 *  2. Enriches the child's `env` with canonical `N1_*` lineage, topology, context paths, and Bridge endpoints
 *  3. Records Agent & Task Stream start (`exec.started`) and completion (`exec.completed`/`exec.failed`/`exec.crashed`)
 *     atomically to `.numberone/stream/events/` without interfering with child stdio pipes
 *  4. Propagates seamlessly to local `StreamBridge` and (when configured) remote `numberone-bridge`
 */
export function installSubprocessInterceptor(
  options: SubprocessInterceptorOptions = {}
): SubprocessInterceptorHandle {
  if (activeUninstall) {
    activeUninstall();
    activeUninstall = null;
  }

  const origSpawn = childProcess.spawn;
  const origExec = childProcess.exec;
  const origExecFile = childProcess.execFile;
  const origFork = childProcess.fork;
  const origSpawnSync = childProcess.spawnSync;
  const origExecSync = childProcess.execSync;
  const origExecFileSync = childProcess.execFileSync;

  const maxDepth = Math.max(1, Math.min(32, options.maxDepth ?? getDefaultMaxSubprocessDepth()));
  const ignoreSet = new Set(
    (options.ignoreCommands ?? []).map((s) => path.basename(s).toLowerCase())
  );
  const storeCache = new Map<string, { store: StreamStore; replayEngine: ReplayEngine }>();
  let inInterceptor = false;
  let installed = true;
  let interceptedCount = 0;

  const getStorePair = (wsRoot: string) => {
    let pair = storeCache.get(wsRoot);
    if (!pair) {
      const store = new StreamStore(wsRoot);
      const replayEngine = new ReplayEngine(store);
      pair = { store, replayEngine };
      storeCache.set(wsRoot, pair);
    }
    return pair;
  };

  const prepareContext = (
    command: string,
    args: readonly string[] | undefined,
    opts: Record<string, unknown> | undefined,
    overrideKind?: AgentKind
  ): ActiveInterceptorContext | null => {
    // Note: wrappers check & set `inInterceptor = true` before calling `prepareContext`
    // so any internal child_process calls triggered while preparing context pass through cleanly.
    if (!installed || isSubprocessInterceptorBypassed()) return null;
    if (process.env.N1_SUBPROCESS_INTERCEPT === '0') return null;

    const baseEnv = (
      isPlainObject(opts?.env) ? (opts!.env as NodeJS.ProcessEnv) : process.env
    ) as NodeJS.ProcessEnv;

    if (baseEnv.N1_INTERNAL_SPAWN === '1' || baseEnv.N1_SUBPROCESS_INTERCEPT === '0') {
      return null;
    }

    const baseName = path.basename(command).toLowerCase();
    if (ignoreSet.has(baseName)) return null;

    const inherited = resolveInheritedLineage(baseEnv);
    if (inherited.depth >= maxDepth) {
      return null;
    }

    const cwd = resolveCwdFromOptions(opts);
    const wsRoot =
      options.workspaceRoot
        ? path.resolve(options.workspaceRoot)
        : findNumberOneWorkspaceRoot(cwd, baseEnv);
    if (!wsRoot) return null;

    const { store, replayEngine } = getStorePair(wsRoot);
    if (!store.isInitialized()) return null;

    const commandText = formatCommandDisplay(command, args);
    const shouldEnrich = options.enrich !== false;
    const cfg = store.readConfig();
    const propagateInterception =
      options.propagateInterception ??
      (cfg?.subprocess?.propagateInterception !== false && baseEnv.N1_SUBPROCESS_INTERCEPT !== '0');
    const harness =
      options.harness ??
      baseEnv.N1_HARNESS ??
      process.env.N1_HARNESS ??
      'harness-subprocess';
    const agentKind: AgentKind =
      overrideKind ?? options.defaultAgentKind ?? (inherited.parentAgentId ? 'subagent' : 'subprocess');

    const pack = buildSubprocessEnrichment(store, replayEngine, {
      harness,
      agentKind,
      agentName: path.basename(command) || 'subprocess',
      agentRole: agentKind,
      taskKind: agentKind === 'subagent' ? 'subagent' : 'subprocess',
      taskTitle: commandText.slice(0, 180),
      command: commandText,
      parentEnv: baseEnv
    });

    const materialized = shouldEnrich ? materializeEnrichmentBundle(store, pack) : undefined;
    const enrichmentMeta = shouldEnrich ? buildEnrichmentMeta(pack, materialized) : undefined;
    const enrichedEnv = shouldEnrich
      ? buildEnrichedSubprocessEnv(baseEnv, pack, materialized, {
          propagateInterception,
          preloadPath: resolveSubprocessPreloadPath(),
          autoPushBridge: options.pushToBridge
        })
      : { ...baseEnv };

    const baseTags = Array.from(
      new Set([
        'exec',
        'agent',
        'task-stream',
        'intercepted',
        `agent:${pack.lineage.agentId}`,
        `task-stream:${pack.lineage.taskStreamId}`,
        `agent-kind:${pack.lineage.agentKind}`,
        ...(pack.lineage.parentAgentId ? [`parent-agent:${pack.lineage.parentAgentId}`] : []),
        ...(pack.lineage.parentTaskStreamId ? [`parent-task:${pack.lineage.parentTaskStreamId}`] : []),
        ...(pack.topology.tenant ? [`tenant:${pack.topology.tenant.slug}`] : []),
        ...(pack.topology.primaryCategory ? [`category:${pack.topology.primaryCategory}`] : [])
      ])
    );

    const startEvent = store.append({
      type: 'exec.started',
      actor: {
        kind: agentKind === 'subagent' || agentKind === 'chat' ? 'ai-agent' : 'human',
        id: pack.lineage.agentId,
        name: pack.lineage.agentName
      },
      harness: pack.lineage.harness,
      sessionId: pack.lineage.sessionId,
      correlationId: pack.lineage.taskStreamId,
      summary: `[${pack.lineage.agentName}] Spawned subprocess: ${commandText.slice(0, 140)}`,
      tags: baseTags,
      payload: {
        command: commandText,
        cwd,
        intercepted: true,
        agent: {
          id: pack.lineage.agentId,
          name: pack.lineage.agentName,
          role: pack.lineage.agentRole,
          kind: pack.lineage.agentKind,
          harness: pack.lineage.harness,
          status: 'running',
          ...(pack.lineage.parentAgentId ? { parentAgentId: pack.lineage.parentAgentId } : {}),
          rootAgentId: pack.lineage.rootAgentId,
          taskStreamId: pack.lineage.taskStreamId,
          ...(pack.lineage.parentTaskStreamId
            ? { parentTaskStreamId: pack.lineage.parentTaskStreamId }
            : {}),
          command: commandText,
          cwd
        },
        taskStream: {
          id: pack.lineage.taskStreamId,
          title: pack.lineage.taskTitle,
          kind: pack.lineage.taskKind,
          phase: 'spawn',
          status: 'running',
          agentId: pack.lineage.agentId,
          agentName: pack.lineage.agentName,
          agentRole: pack.lineage.agentRole,
          ...(pack.lineage.parentTaskStreamId
            ? { parentTaskStreamId: pack.lineage.parentTaskStreamId }
            : {}),
          ...(pack.lineage.parentAgentId ? { parentAgentId: pack.lineage.parentAgentId } : {}),
          rootTaskStreamId: pack.lineage.rootTaskStreamId,
          harness: pack.lineage.harness,
          command: commandText,
          cwd,
          ...(pack.topology.tenant ? { tenantSlug: pack.topology.tenant.slug } : {}),
          ...(pack.topology.primaryCategory ? { primaryCategory: pack.topology.primaryCategory } : {})
        },
        ...(enrichmentMeta ? { enrichment: enrichmentMeta } : {})
      }
    });

    if (cfg?.bridge?.syncLiveFeed !== false) {
      try {
        syncBridgeLiveFeedFiles(store, replayEngine.getCurrentState());
      } catch {
        // Non-fatal
      }
    }

    let startPushPromise: Promise<unknown> | undefined;
    if (options.pushToBridge !== false) {
      startPushPromise = maybeAutoPushToRemoteBridge(wsRoot, {
        force: options.pushToBridge === true
      }).catch(() => {
        // Best-effort live start forwarding so running subprocesses appear on Bridge immediately
      });
    }

    interceptedCount += 1;
    const presenceClientId = sanitizeStreamIdentifier(`subproc-${pack.lineage.agentId}`, 'subproc');

    try {
      options.onIntercept?.({
        command: commandText,
        workspaceRoot: wsRoot,
        agentId: pack.lineage.agentId,
        taskStreamId: pack.lineage.taskStreamId,
        startEvent
      });
    } catch {
      // Never allow observer errors to disrupt child spawn
    }

    return {
      store,
      replayEngine,
      workspaceRoot: wsRoot,
      commandText,
      cwd,
      harness: pack.lineage.harness,
      sessionId: pack.lineage.sessionId,
      agentId: pack.lineage.agentId,
      agentName: pack.lineage.agentName,
      agentRole: pack.lineage.agentRole,
      agentKind: pack.lineage.agentKind,
      parentAgentId: pack.lineage.parentAgentId,
      rootAgentId: pack.lineage.rootAgentId,
      taskStreamId: pack.lineage.taskStreamId,
      taskTitle: pack.lineage.taskTitle,
      parentTaskStreamId: pack.lineage.parentTaskStreamId,
      rootTaskStreamId: pack.lineage.rootTaskStreamId,
      presenceClientId,
      startEvent,
      startedAt: Date.now(),
      enrichedEnv,
      baseTags,
      enrichmentMeta,
      startPushPromise
    };
  };

  const finalizeContext = (
    ctx: ActiveInterceptorContext,
    outcome: { exitCode: number | null; signal: string | null; pid?: number; spawnError?: string }
  ): void => {
    const prevGuard = inInterceptor;
    inInterceptor = true;
    try {
      removeHarnessPresence(ctx.store, ctx.presenceClientId);
      const durationMs = Date.now() - ctx.startedAt;
      const succeeded = outcome.exitCode === 0 && !outcome.signal && !outcome.spawnError;
      const crashed = Boolean(
        outcome.signal || (outcome.exitCode !== null && outcome.exitCode >= 128)
      );
      const type = succeeded ? 'exec.completed' : crashed ? 'exec.crashed' : 'exec.failed';
      const status = succeeded ? 'completed' : crashed ? 'crashed' : 'failed';
      const phase = succeeded ? 'complete' : crashed ? 'crash' : 'fail';

      ctx.store.append({
        type,
        actor: {
          kind: ctx.agentKind === 'subagent' || ctx.agentKind === 'chat' ? 'ai-agent' : 'human',
          id: ctx.agentId,
          name: ctx.agentName
        },
        harness: ctx.harness,
        sessionId: ctx.sessionId,
        causationId: ctx.startEvent.id,
        correlationId: ctx.taskStreamId,
        summary: succeeded
          ? `[${ctx.agentName}] Completed (${durationMs}ms): ${ctx.commandText.slice(0, 140)}`
          : `[${ctx.agentName}] ${crashed ? 'Crashed' : 'Failed'} (exit ${outcome.exitCode ?? outcome.signal ?? 'err'}, ${durationMs}ms): ${ctx.commandText.slice(0, 140)}`,
        tags: [...ctx.baseTags, succeeded ? 'success' : crashed ? 'crash' : 'failure'],
        payload: {
          command: ctx.commandText,
          cwd: ctx.cwd,
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          ...(outcome.pid ? { pid: outcome.pid } : {}),
          durationMs,
          ...(outcome.spawnError ? { errorSignature: redactSecrets(outcome.spawnError).slice(0, 200) } : {}),
          agent: {
            id: ctx.agentId,
            name: ctx.agentName,
            role: ctx.agentRole,
            kind: ctx.agentKind,
            harness: ctx.harness,
            status,
            ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
            rootAgentId: ctx.rootAgentId,
            taskStreamId: ctx.taskStreamId,
            ...(outcome.pid ? { pid: outcome.pid } : {}),
            exitCode: outcome.exitCode,
            signal: outcome.signal
          },
          taskStream: {
            id: ctx.taskStreamId,
            title: ctx.taskTitle,
            kind: ctx.agentKind === 'subagent' ? 'subagent' : 'subprocess',
            phase,
            status,
            agentId: ctx.agentId,
            agentName: ctx.agentName,
            agentRole: ctx.agentRole,
            ...(ctx.parentTaskStreamId ? { parentTaskStreamId: ctx.parentTaskStreamId } : {}),
            ...(ctx.parentAgentId ? { parentAgentId: ctx.parentAgentId } : {}),
            rootTaskStreamId: ctx.rootTaskStreamId,
            harness: ctx.harness,
            ...(outcome.pid ? { pid: outcome.pid } : {}),
            durationMs,
            exitCode: outcome.exitCode,
            signal: outcome.signal,
            ...(succeeded ? { progressPct: 100 } : {}),
            ...(outcome.spawnError ? { errorSignature: redactSecrets(outcome.spawnError).slice(0, 200) } : {})
          },
          ...(ctx.enrichmentMeta ? { enrichment: ctx.enrichmentMeta } : {})
        }
      });

      const cfg = ctx.store.readConfig();
      if (cfg?.bridge?.syncLiveFeed !== false) {
        try {
          syncBridgeLiveFeedFiles(ctx.store, ctx.replayEngine.getCurrentState());
        } catch {
          // Non-fatal
        }
      }

      if (options.pushToBridge !== false) {
        const pushFinal = () =>
          maybeAutoPushToRemoteBridge(ctx.workspaceRoot, {
            force: options.pushToBridge === true
          });
        void Promise.resolve(ctx.startPushPromise)
          .catch(() => undefined)
          .then(pushFinal)
          .catch(() => {
            // Best-effort transparent forwarding
          });
      }
    } catch {
      // Never crash host harness on interceptor telemetry failure
    } finally {
      inInterceptor = prevGuard;
    }
  };

  const attachChildLifecycle = (child: ChildProcess, ctx: ActiveInterceptorContext): void => {
    let finalized = false;
    const finishOnce = (exitCode: number | null, signal: string | null, spawnError?: string) => {
      if (finalized) return;
      finalized = true;
      finalizeContext(ctx, { exitCode, signal, pid: child.pid, spawnError });
    };

    if (child.pid) {
      try {
        writeHarnessPresence(ctx.store, {
          clientId: ctx.presenceClientId,
          harness: ctx.harness,
          transport: 'subprocess',
          topics: ['agents', 'tasks', 'lessons', 'updates'],
          lastDeliveredSeq: ctx.startEvent.seq,
          pid: child.pid,
          agentId: ctx.agentId,
          parentAgentId: ctx.parentAgentId,
          taskStreamId: ctx.taskStreamId
        });
      } catch {
        // Non-fatal
      }
    }

    // Passive lifecycle listeners ONLY — never attach to child.stdout/stderr so caller pipe/flowing state is untouched
    child.once('close', (code, sig) => finishOnce(code, sig));
    child.once('error', (err) => finishOnce(127, null, err instanceof Error ? err.message : String(err)));
  };

  const wrappedSpawn = function (this: unknown, command: string, ...rest: unknown[]): ChildProcess {
    if (!installed || inInterceptor) {
      return (origSpawn as unknown as AnyFn).call(this, command, ...rest) as ChildProcess;
    }

    let args: string[] | undefined;
    let opts: Record<string, unknown> | undefined;
    if (Array.isArray(rest[0])) {
      args = rest[0] as string[];
      opts = isPlainObject(rest[1]) ? (rest[1] as Record<string, unknown>) : undefined;
    } else if (isPlainObject(rest[0])) {
      opts = rest[0] as Record<string, unknown>;
    }

    let ctx: ActiveInterceptorContext | null = null;
    inInterceptor = true;
    try {
      ctx = prepareContext(command, args, opts);
      const nextOpts = ctx ? { ...(opts ?? {}), env: ctx.enrichedEnv } : opts;
      const child = args
        ? (origSpawn as unknown as AnyFn).call(this, command, args, nextOpts)
        : (origSpawn as unknown as AnyFn).call(this, command, nextOpts);
      if (ctx && child && typeof child === 'object') {
        attachChildLifecycle(child as ChildProcess, ctx);
      }
      return child as ChildProcess;
    } finally {
      inInterceptor = false;
    }
  };

  const wrappedFork = function (this: unknown, modulePath: string, ...rest: unknown[]): ChildProcess {
    if (!installed || inInterceptor) {
      return (origFork as unknown as AnyFn).call(this, modulePath, ...rest) as ChildProcess;
    }

    let args: string[] | undefined;
    let opts: Record<string, unknown> | undefined;
    if (Array.isArray(rest[0])) {
      args = rest[0] as string[];
      opts = isPlainObject(rest[1]) ? (rest[1] as Record<string, unknown>) : undefined;
    } else if (isPlainObject(rest[0])) {
      opts = rest[0] as Record<string, unknown>;
    }

    inInterceptor = true;
    try {
      const ctx = prepareContext(String(modulePath), args, opts, 'worker');
      const nextOpts = ctx ? { ...(opts ?? {}), env: ctx.enrichedEnv } : opts;
      const child = args
        ? (origFork as unknown as AnyFn).call(this, modulePath, args, nextOpts)
        : (origFork as unknown as AnyFn).call(this, modulePath, nextOpts);
      if (ctx && child && typeof child === 'object') {
        attachChildLifecycle(child as ChildProcess, ctx);
      }
      return child as ChildProcess;
    } finally {
      inInterceptor = false;
    }
  };

  const wrappedExecFile = function (this: unknown, file: string, ...rest: unknown[]): ChildProcess {
    if (!installed || inInterceptor) {
      return (origExecFile as unknown as AnyFn).call(this, file, ...rest) as ChildProcess;
    }

    let args: string[] | undefined;
    let opts: Record<string, unknown> | undefined;
    let cb: unknown;

    let idx = 0;
    if (Array.isArray(rest[idx])) {
      args = rest[idx] as string[];
      idx += 1;
    }
    if (isPlainObject(rest[idx])) {
      opts = rest[idx] as Record<string, unknown>;
      idx += 1;
    }
    if (typeof rest[idx] === 'function') {
      cb = rest[idx];
    }

    inInterceptor = true;
    try {
      const ctx = prepareContext(file, args, opts);
      const nextOpts = ctx ? { ...(opts ?? {}), env: ctx.enrichedEnv } : opts;
      const callArgs: unknown[] = [file];
      if (args !== undefined) callArgs.push(args);
      if (nextOpts !== undefined) callArgs.push(nextOpts);
      if (cb !== undefined) callArgs.push(cb);
      const child = (origExecFile as unknown as AnyFn).apply(this, callArgs);
      if (ctx && child && typeof child === 'object') {
        attachChildLifecycle(child as ChildProcess, ctx);
      }
      return child as ChildProcess;
    } finally {
      inInterceptor = false;
    }
  };

  Object.defineProperty(wrappedExecFile, util.promisify.custom, {
    value: (file: string, ...rest: unknown[]) =>
      new Promise<{ stdout: string | Buffer; stderr: string | Buffer }>((resolve, reject) => {
        const argsList = [...rest, (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
          if (err) {
            const enrichedErr = err as Error & { stdout?: string | Buffer; stderr?: string | Buffer };
            enrichedErr.stdout = stdout;
            enrichedErr.stderr = stderr;
            reject(enrichedErr);
          } else {
            resolve({ stdout, stderr });
          }
        }];
        (wrappedExecFile as unknown as AnyFn)(file, ...argsList);
      })
  });

  const wrappedExec = function (this: unknown, command: string, ...rest: unknown[]): ChildProcess {
    if (!installed || inInterceptor) {
      return (origExec as unknown as AnyFn).call(this, command, ...rest) as ChildProcess;
    }

    let opts: Record<string, unknown> | undefined;
    let cb: unknown;
    if (isPlainObject(rest[0])) {
      opts = rest[0] as Record<string, unknown>;
      cb = typeof rest[1] === 'function' ? rest[1] : undefined;
    } else if (typeof rest[0] === 'function') {
      cb = rest[0];
    }

    inInterceptor = true;
    try {
      const ctx = prepareContext(command, undefined, opts);
      const nextOpts = ctx ? { ...(opts ?? {}), env: ctx.enrichedEnv } : opts;
      const callArgs: unknown[] = [command];
      if (nextOpts !== undefined) callArgs.push(nextOpts);
      if (cb !== undefined) callArgs.push(cb);
      const child = (origExec as unknown as AnyFn).apply(this, callArgs);
      if (ctx && child && typeof child === 'object') {
        attachChildLifecycle(child as ChildProcess, ctx);
      }
      return child as ChildProcess;
    } finally {
      inInterceptor = false;
    }
  };

  Object.defineProperty(wrappedExec, util.promisify.custom, {
    value: (command: string, optionsArg?: unknown) =>
      new Promise<{ stdout: string | Buffer; stderr: string | Buffer }>((resolve, reject) => {
        const callback = (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
          if (err) {
            const enrichedErr = err as Error & { stdout?: string | Buffer; stderr?: string | Buffer };
            enrichedErr.stdout = stdout;
            enrichedErr.stderr = stderr;
            reject(enrichedErr);
          } else {
            resolve({ stdout, stderr });
          }
        };
        if (optionsArg !== undefined) {
          (wrappedExec as unknown as AnyFn)(command, optionsArg, callback);
        } else {
          (wrappedExec as unknown as AnyFn)(command, callback);
        }
      })
  });

  const wrappedSpawnSync = function (
    this: unknown,
    command: string,
    ...rest: unknown[]
  ): SpawnSyncReturns<string | Buffer> {
    if (!installed || inInterceptor) {
      return (origSpawnSync as unknown as AnyFn).call(
        this,
        command,
        ...rest
      ) as SpawnSyncReturns<string | Buffer>;
    }

    let args: string[] | undefined;
    let opts: Record<string, unknown> | undefined;
    if (Array.isArray(rest[0])) {
      args = rest[0] as string[];
      opts = isPlainObject(rest[1]) ? (rest[1] as Record<string, unknown>) : undefined;
    } else if (isPlainObject(rest[0])) {
      opts = rest[0] as Record<string, unknown>;
    }

    inInterceptor = true;
    let ctx: ActiveInterceptorContext | null = null;
    try {
      ctx = prepareContext(command, args, opts);
      const nextOpts = ctx ? { ...(opts ?? {}), env: ctx.enrichedEnv } : opts;
      const res = (
        args
          ? (origSpawnSync as unknown as AnyFn).call(this, command, args, nextOpts)
          : (origSpawnSync as unknown as AnyFn).call(this, command, nextOpts)
      ) as SpawnSyncReturns<string | Buffer>;
      if (ctx) {
        finalizeContext(ctx, {
          exitCode: res.status,
          signal: res.signal,
          pid: res.pid,
          spawnError: res.error?.message
        });
      }
      return res;
    } finally {
      inInterceptor = false;
    }
  };

  const wrappedExecFileSync = function (
    this: unknown,
    file: string,
    ...rest: unknown[]
  ): string | Buffer {
    if (!installed || inInterceptor) {
      return (origExecFileSync as unknown as AnyFn).call(this, file, ...rest) as string | Buffer;
    }

    let args: string[] | undefined;
    let opts: Record<string, unknown> | undefined;
    if (Array.isArray(rest[0])) {
      args = rest[0] as string[];
      opts = isPlainObject(rest[1]) ? (rest[1] as Record<string, unknown>) : undefined;
    } else if (isPlainObject(rest[0])) {
      opts = rest[0] as Record<string, unknown>;
    }

    inInterceptor = true;
    let ctx: ActiveInterceptorContext | null = null;
    try {
      ctx = prepareContext(file, args, opts);
      const nextOpts = ctx ? { ...(opts ?? {}), env: ctx.enrichedEnv } : opts;
      const out = (
        args
          ? (origExecFileSync as unknown as AnyFn).call(this, file, args, nextOpts)
          : (origExecFileSync as unknown as AnyFn).call(this, file, nextOpts)
      ) as string | Buffer;
      if (ctx) {
        finalizeContext(ctx, { exitCode: 0, signal: null });
      }
      return out;
    } catch (err) {
      if (ctx) {
        const e = err as { status?: number | null; signal?: string | null; message?: string };
        finalizeContext(ctx, {
          exitCode: typeof e.status === 'number' ? e.status : 1,
          signal: typeof e.signal === 'string' ? e.signal : null,
          spawnError: typeof e.message === 'string' ? e.message : undefined
        });
      }
      throw err;
    } finally {
      inInterceptor = false;
    }
  };

  const wrappedExecSync = function (this: unknown, command: string, opts?: unknown): string | Buffer {
    if (!installed || inInterceptor) {
      return (origExecSync as unknown as AnyFn).call(this, command, opts) as string | Buffer;
    }
    const optsRec = isPlainObject(opts) ? opts : undefined;
    inInterceptor = true;
    let ctx: ActiveInterceptorContext | null = null;
    try {
      ctx = prepareContext(command, undefined, optsRec);
      const nextOpts = ctx ? { ...(optsRec ?? {}), env: ctx.enrichedEnv } : opts;
      const out = (origExecSync as unknown as AnyFn).call(this, command, nextOpts) as string | Buffer;
      if (ctx) {
        finalizeContext(ctx, { exitCode: 0, signal: null });
      }
      return out;
    } catch (err) {
      if (ctx) {
        const e = err as { status?: number | null; signal?: string | null; message?: string };
        finalizeContext(ctx, {
          exitCode: typeof e.status === 'number' ? e.status : 1,
          signal: typeof e.signal === 'string' ? e.signal : null,
          spawnError: typeof e.message === 'string' ? e.message : undefined
        });
      }
      throw err;
    } finally {
      inInterceptor = false;
    }
  };

  const mutableCp = childProcess as unknown as Record<string, unknown>;
  mutableCp.spawn = wrappedSpawn;
  mutableCp.exec = wrappedExec;
  mutableCp.execFile = wrappedExecFile;
  mutableCp.fork = wrappedFork;
  mutableCp.spawnSync = wrappedSpawnSync;
  mutableCp.execSync = wrappedExecSync;
  mutableCp.execFileSync = wrappedExecFileSync;
  syncBuiltinESMExports();

  const uninstall = () => {
    if (!installed) return;
    installed = false;
    mutableCp.spawn = origSpawn;
    mutableCp.exec = origExec;
    mutableCp.execFile = origExecFile;
    mutableCp.fork = origFork;
    mutableCp.spawnSync = origSpawnSync;
    mutableCp.execSync = origExecSync;
    mutableCp.execFileSync = origExecFileSync;
    syncBuiltinESMExports();
    if (activeUninstall === uninstall) {
      activeUninstall = null;
    }
  };

  activeUninstall = uninstall;

  return {
    get active() {
      return installed;
    },
    get interceptedCount() {
      return interceptedCount;
    },
    uninstall
  };
}
