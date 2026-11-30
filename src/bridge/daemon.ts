import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StreamStore } from '../core/stream-store.js';
import { atomicWriteJsonSync, ensureDir, readJsonSafe } from '../utils/fs-helpers.js';
import { isProcessAlive, readProcStartTicks, withFileLockSync } from '../utils/lock.js';

export interface BridgeDaemonPidRecord {
  pid: number;
  startedAt: string;
  workspaceRoot: string;
  cliEntryScript: string;
  procStartTicks?: string | null;
}

export interface BridgeDaemonStatus {
  running: boolean;
  pid: number | null;
  startedAt: string | null;
  pidFile: string;
  logFile: string;
}

export interface BridgeDaemonStartOptions {
  httpPort?: number;
  httpHost?: string;
  allowRemoteBind?: boolean;
  pollIntervalMs?: number;
  releasePollIntervalMs?: number;
  releaseFeedUrl?: string;
  channel?: 'latest' | 'next' | 'beta' | 'rc';
  noReleaseWatch?: boolean;
  noLiveFeed?: boolean;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_ARR, 0, 0, Math.max(1, ms));
}

function verifyPidMatchesBridge(
  pid: number,
  workspaceRoot: string,
  expectedStartTicks?: string | null
): boolean {
  if (!isProcessAlive(pid)) return false;

  if (expectedStartTicks) {
    const liveTicks = readProcStartTicks(pid);
    if (liveTicks !== null && liveTicks !== expectedStartTicks) {
      return false;
    }
  }

  const cmdlinePath = `/proc/${pid}/cmdline`;
  if (fs.existsSync(cmdlinePath)) {
    try {
      const raw = fs.readFileSync(cmdlinePath, 'utf8');
      const args = raw.split('\0').filter((s) => s.length > 0);
      const hasBridge = args.includes('bridge');
      const wsIdx = args.indexOf('--workspace');
      const exactWsMatch =
        (wsIdx !== -1 && args[wsIdx + 1] === workspaceRoot) ||
        args.includes(`--workspace=${workspaceRoot}`);
      return hasBridge && exactWsMatch;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Detached background daemon manager for `n1 bridge start` / `n1 bridge stop`
 * with Linux `/proc/<pid>/stat` start-tick binding and PID-reuse protection.
 */
export class BridgeDaemonManager {
  private readonly pidFile: string;
  private readonly logFile: string;
  private readonly lockFile: string;
  private readonly workspaceRoot: string;

  constructor(store: StreamStore) {
    this.workspaceRoot = store.workspaceRoot;
    this.pidFile = path.join(store.bridgeDir, 'daemon.pid');
    this.logFile = path.join(store.bridgeDir, 'daemon.log');
    this.lockFile = path.join(store.bridgeDir, '.daemon.lock');
  }

  private readPidRecord(): BridgeDaemonPidRecord | null {
    const json = readJsonSafe<BridgeDaemonPidRecord>(this.pidFile, 16_384, path.dirname(this.pidFile));
    if (json && typeof json.pid === 'number' && Number.isFinite(json.pid)) {
      return json;
    }
    return null;
  }

  private rotateLogIfOversized(): void {
    try {
      const stat = fs.lstatSync(this.logFile);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to write bridge daemon log to symlink: ${this.logFile}`);
      }
      if (stat.isFile() && stat.size > MAX_LOG_BYTES) {
        fs.renameSync(this.logFile, `${this.logFile}.1`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
  }

  public getStatus(): BridgeDaemonStatus {
    const record = this.readPidRecord();
    if (!record) {
      return {
        running: false,
        pid: null,
        startedAt: null,
        pidFile: this.pidFile,
        logFile: this.logFile
      };
    }

    if (verifyPidMatchesBridge(record.pid, this.workspaceRoot, record.procStartTicks)) {
      return {
        running: true,
        pid: record.pid,
        startedAt: record.startedAt || null,
        pidFile: this.pidFile,
        logFile: this.logFile
      };
    }

    return {
      running: false,
      pid: null,
      startedAt: null,
      pidFile: this.pidFile,
      logFile: this.logFile
    };
  }

  public startDetached(
    cliEntryScript: string,
    options: BridgeDaemonStartOptions = {}
  ): BridgeDaemonStatus {
    ensureDir(path.dirname(this.logFile), 0o700);
    return withFileLockSync(this.lockFile, () => {
      const existing = this.getStatus();
      if (existing.running) return existing;

      this.rotateLogIfOversized();

      const args = [cliEntryScript, 'bridge', 'start', '--foreground', '--workspace', this.workspaceRoot];
      if (options.httpPort !== undefined) args.push('--http-port', String(options.httpPort));
      if (options.httpHost) args.push('--http-host', options.httpHost);
      if (options.allowRemoteBind) args.push('--allow-remote-bind');
      if (options.pollIntervalMs !== undefined) args.push('--poll-ms', String(options.pollIntervalMs));
      if (options.releasePollIntervalMs !== undefined) {
        args.push('--release-poll-ms', String(options.releasePollIntervalMs));
      }
      if (options.releaseFeedUrl) args.push('--release-feed', options.releaseFeedUrl);
      if (options.channel) args.push('--channel', options.channel);
      if (options.noReleaseWatch) args.push('--no-release-watch');
      if (options.noLiveFeed) args.push('--no-live-feed');

      const openFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (fs.constants.O_NOFOLLOW ?? 0);
      const outFd = fs.openSync(this.logFile, openFlags, 0o600);
      let childPid: number | undefined;
      try {
        const child = spawn(process.execPath, args, {
          cwd: this.workspaceRoot,
          detached: true,
          stdio: ['ignore', outFd, outFd]
        });
        child.on('error', () => {
          // Handled via missing childPid below
        });
        child.unref();
        childPid = child.pid;
      } finally {
        try {
          fs.closeSync(outFd);
        } catch {
          // ignore
        }
      }

      const startedAt = new Date().toISOString();
      if (childPid) {
        const record: BridgeDaemonPidRecord = {
          pid: childPid,
          startedAt,
          workspaceRoot: this.workspaceRoot,
          cliEntryScript,
          procStartTicks: readProcStartTicks(childPid)
        };
        atomicWriteJsonSync(this.pidFile, record, 0o600);
      }

      return {
        running: Boolean(childPid && isProcessAlive(childPid)),
        pid: childPid ?? null,
        startedAt: childPid ? startedAt : null,
        pidFile: this.pidFile,
        logFile: this.logFile
      };
    });
  }

  public stop(): { stopped: boolean; pid: number | null; reason?: string } {
    ensureDir(path.dirname(this.lockFile), 0o700);
    return withFileLockSync(this.lockFile, () => {
      const record = this.readPidRecord();
      if (!record) {
        return { stopped: false, pid: null, reason: 'No bridge daemon PID file found.' };
      }
      if (!verifyPidMatchesBridge(record.pid, this.workspaceRoot, record.procStartTicks)) {
        if (fs.existsSync(this.pidFile)) {
          try {
            fs.unlinkSync(this.pidFile);
          } catch {
            // ignore
          }
        }
        const alive = isProcessAlive(record.pid);
        return {
          stopped: false,
          pid: null,
          reason: alive
            ? `PID ${record.pid} is alive but is not a Number One bridge daemon for ${this.workspaceRoot}; refused to kill (PID reuse guard).`
            : `Stale bridge PID ${record.pid} is no longer running; cleaned up daemon.pid.`
        };
      }

      try {
        process.kill(record.pid, 'SIGTERM');
      } catch {
        // already stopped
      }

      const deadline = Date.now() + 3000;
      while (
        Date.now() < deadline &&
        verifyPidMatchesBridge(record.pid, this.workspaceRoot, record.procStartTicks)
      ) {
        sleepSyncMs(50);
      }

      const stillRunning = verifyPidMatchesBridge(
        record.pid,
        this.workspaceRoot,
        record.procStartTicks
      );
      if (!stillRunning) {
        try {
          if (fs.existsSync(this.pidFile)) fs.unlinkSync(this.pidFile);
        } catch {
          // ignore
        }
      }
      return {
        stopped: !stillRunning,
        pid: record.pid,
        reason: stillRunning ? `Sent SIGTERM to bridge PID ${record.pid}, still shutting down.` : undefined
      };
    });
  }
}
