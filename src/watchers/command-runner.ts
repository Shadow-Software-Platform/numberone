import { ReportLessonUsedResult } from '../core/lesson-consumer.js';
import { ReplayEngine } from '../core/replay-engine.js';
import { StreamStore } from '../core/stream-store.js';
import {
  AgentKind,
  AgentRecord,
  StreamEvent,
  SubprocessEnrichmentPack,
  TaskStreamKind,
  TaskStreamRecord
} from '../core/types.js';
import {
  spawnEnrichedSubprocess,
  MaterializedEnrichmentFiles
} from '../harness/subprocess-bridge.js';
import { RemoteIncrementalPushResult } from '../bridge/remote-bridge-sync.js';
import { shellSingleQuote } from './git-hooks.js';

export interface CommandRunOptions {
  /** Human-readable command string (and shell command when `argv` is not provided). */
  command: string;
  /**
   * Optional direct executable + argument vector (spawns with `shell: false`,
   * avoiding double-shell quoting bugs and shell metacharacter injection).
   */
  argv?: string[];
  cwd?: string;
  harness?: string;
  sessionId?: string;
  actorId?: string;
  tags?: string[];
  silent?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Maximum bytes buffered in memory per stream (stdout/stderr). Default 2 MB. */
  maxCaptureBytes?: number;
  /** Optional command timeout in milliseconds (sends SIGTERM then SIGKILL). */
  timeoutMs?: number;
  /** Optional agent & task stream overrides for subprocess lineage. */
  agentId?: string;
  agentName?: string;
  agentRole?: string;
  agentKind?: AgentKind;
  parentAgentId?: string;
  taskStreamId?: string;
  taskTitle?: string;
  taskKind?: TaskStreamKind;
  parentTaskStreamId?: string;
  intent?: string;
  focusPaths?: string[];
  /** Enrich child subprocess env & context files with Number One data (default true). */
  enrich?: boolean;
  /** Emit live stdout/stderr chunks & ::n1-task:: progress events to task stream (default false for exec). */
  streamOutput?: boolean;
  /** Propagate transparent Node.js child_process preload hook into spawned child via NODE_OPTIONS. */
  propagateInterception?: boolean;
  /** Transparently push agent & task stream events to configured remote Bridge. */
  pushToBridge?: boolean;
  bridgeUrl?: string;
  allowPrivateHosts?: boolean;
}

export interface CommandRunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncatedBytes: number;
  stderrTruncatedBytes: number;
  startEvent: StreamEvent;
  endEvent: StreamEvent;
  autoCapturedLesson?: StreamEvent;
  triggeredLessons?: ReportLessonUsedResult[];
  agent?: AgentRecord;
  taskStream?: TaskStreamRecord;
  enrichment?: SubprocessEnrichmentPack;
  materialized?: MaterializedEnrichmentFiles;
  chunkEvents?: StreamEvent[];
  bridgePush?: RemoteIncrementalPushResult;
}

/**
 * Executes a workspace command with Number One subprocess enrichment, first-class
 * agent & task stream tracking, bounded stdout/stderr memory capture, optional timeout,
 * parent signal forwarding, shell-free `argv` support, automatic secret redaction,
 * crash -> fix lesson correlation, automatic error-to-lesson trigger reporting,
 * and seamless Bridge production.
 */
export async function runWatchedCommand(
  store: StreamStore,
  options: CommandRunOptions
): Promise<CommandRunResult> {
  const replayEngine = new ReplayEngine(store);
  const res = await spawnEnrichedSubprocess(store, replayEngine, {
    command: options.command,
    argv: options.argv,
    cwd: options.cwd,
    harness: options.harness ?? 'cli',
    sessionId: options.sessionId ?? `exec-${Date.now()}`,
    actorId: options.actorId ?? process.env.USER ?? 'operator',
    tags: options.tags,
    silent: options.silent,
    env: options.env,
    maxCaptureBytes: options.maxCaptureBytes,
    timeoutMs: options.timeoutMs,
    agentId: options.agentId,
    agentName: options.agentName,
    agentRole: options.agentRole ?? 'command',
    agentKind: options.agentKind ?? 'subprocess',
    parentAgentId: options.parentAgentId,
    taskStreamId: options.taskStreamId,
    taskTitle: options.taskTitle,
    taskKind: options.taskKind ?? 'command',
    parentTaskStreamId: options.parentTaskStreamId,
    intent: options.intent,
    focusPaths: options.focusPaths,
    enrich: options.enrich !== false,
    streamOutput: options.streamOutput ?? false,
    propagateInterception: options.propagateInterception,
    pushToBridge: options.pushToBridge,
    bridgeUrl: options.bridgeUrl,
    allowPrivateHosts: options.allowPrivateHosts
  });

  return {
    exitCode: res.exitCode,
    signal: res.signal,
    timedOut: res.timedOut,
    durationMs: res.durationMs,
    stdout: res.stdout,
    stderr: res.stderr,
    stdoutTruncatedBytes: res.stdoutTruncatedBytes,
    stderrTruncatedBytes: res.stderrTruncatedBytes,
    startEvent: res.startEvent,
    endEvent: res.endEvent,
    autoCapturedLesson: res.autoCapturedLesson,
    triggeredLessons: res.triggeredLessons,
    agent: res.agent,
    taskStream: res.taskStream,
    enrichment: res.enrichment,
    materialized: res.materialized,
    chunkEvents: res.chunkEvents,
    bridgePush: res.bridgePush
  };
}

function formatSafeShellHookCommand(cliCommand: string | string[]): string {
  if (Array.isArray(cliCommand)) {
    if (cliCommand.length === 0) {
      throw new Error('CLI command array for shell hook cannot be empty.');
    }
    for (const part of cliCommand) {
      if (!part || /[\r\n\0]/.test(part)) {
        throw new Error(`Unsafe CLI command token for shell hook: ${part}`);
      }
    }
    return cliCommand.map((p) => shellSingleQuote(p)).join(' ');
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(cliCommand)) {
    throw new Error(`Unsafe CLI command for shell hook: ${cliCommand}`);
  }
  return shellSingleQuote(cliCommand);
}

/**
 * Generates injection-safe bash/zsh shell hooks using environment variables
 * (`N1_SHELL_CMD` and `N1_SHELL_EXIT`), strict POSIX single-quoting, and command-activity guards.
 */
export function generateShellHook(
  shell: 'bash' | 'zsh' = 'bash',
  cliCommand: string | string[] = 'numberone'
): string {
  const safeInvocation = formatSafeShellHookCommand(cliCommand);
  if (shell === 'zsh') {
    return [
      '# Number One Zsh Integration — add to ~/.zshrc',
      '__N1_CMD_ACTIVE=0',
      '__N1_LAST_CMD=""',
      '__n1_preexec() {',
      '  __N1_LAST_CMD="$1"',
      '  __N1_CMD_ACTIVE=1',
      '}',
      '__n1_precmd() {',
      '  local ec=$?',
      '  if [ "$__N1_CMD_ACTIVE" -eq 1 ] && [ "$ec" -ne 0 ] && [ -n "$__N1_LAST_CMD" ] && [ -f ".numberone/config.json" ]; then',
      `    N1_SHELL_CMD="$__N1_LAST_CMD" N1_SHELL_EXIT="$ec" N1_SHELL_NAME="zsh" ${safeInvocation} record-shell-failure >/dev/null 2>&1 || true`,
      '  fi',
      '  __N1_CMD_ACTIVE=0',
      '  __N1_LAST_CMD=""',
      '}',
      'autoload -Uz add-zsh-hook',
      'add-zsh-hook preexec __n1_preexec',
      'add-zsh-hook precmd __n1_precmd'
    ].join('\n');
  }
  return [
    '# Number One Bash Integration — add to ~/.bashrc',
    '__N1_CMD_ACTIVE=0',
    '__N1_LAST_CMD=""',
    '__n1_preexec() {',
    '  case "$1" in',
    '    __n1_prompt_command*|__n1_preexec*) return 0 ;;',
    '  esac',
    '  __N1_LAST_CMD="$1"',
    '  __N1_CMD_ACTIVE=1',
    '}',
    '__n1_prompt_command() {',
    '  local ec=$?',
    '  if [ "$__N1_CMD_ACTIVE" -eq 1 ] && [ "$ec" -ne 0 ] && [ -n "$__N1_LAST_CMD" ] && [ -f ".numberone/config.json" ]; then',
    `    N1_SHELL_CMD="$__N1_LAST_CMD" N1_SHELL_EXIT="$ec" N1_SHELL_NAME="bash" ${safeInvocation} record-shell-failure >/dev/null 2>&1 || true`,
    '  fi',
    '  __N1_CMD_ACTIVE=0',
    '  __N1_LAST_CMD=""',
    '}',
    'trap \'__n1_preexec "$BASH_COMMAND"\' DEBUG',
    'PROMPT_COMMAND="__n1_prompt_command${PROMPT_COMMAND:+; $PROMPT_COMMAND}"'
  ].join('\n');
}
