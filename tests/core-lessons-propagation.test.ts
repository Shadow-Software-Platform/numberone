import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_LESSON_TESTING_SUITES_ID,
  CORE_NUMBER_ONE_LESSONS,
  getGlobalLessonsPath,
  getInstitutionalLessons,
  readGlobalLessonRegistry
} from '../src/core/core-lessons.js';
import { syncBridgeLiveFeedFiles } from '../src/bridge/stream-bridge.js';
import { NumberOneAgent } from '../src/harness/number-one.js';

const tmpDirs: string[] = [];

function createTempDir(prefix = 'n1-core-lessons-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Core Institutional Lessons & Fleet-Wide Lesson Propagation', () => {
  it('propagates the built-in mandatory testing-suites invariant across brief, consult, subprocess enrichment, live Bridge feed, and all harness shims', () => {
    expect(CORE_NUMBER_ONE_LESSONS.some((l) => l.id === CORE_LESSON_TESTING_SUITES_ID)).toBe(true);

    const ws = createTempDir('n1-core-ws-');
    const agent = new NumberOneAgent(ws);
    const attached = agent.attach({
      workspaceName: 'demo-service',
      installHooks: false,
      installShims: true,
      backfillGitCommits: 0
    });

    // 1. All universal harness shims contain Rule #8
    expect(attached.shimsInstalled).toEqual(
      expect.arrayContaining([
        'AGENTS.md',
        'CLAUDE.md',
        '.cursor/rules/numberone.mdc',
        '.github/copilot-instructions.md'
      ])
    );
    for (const rel of [
      'AGENTS.md',
      'CLAUDE.md',
      '.cursor/rules/numberone.mdc',
      '.github/copilot-instructions.md'
    ]) {
      const text = fs.readFileSync(path.join(ws, rel), 'utf8');
      expect(text).toContain('Never release or deploy features without automated testing suites');
    }

    // 2. Authoritative brief surfaces Core Number One Invariants
    const brief = agent.getAuthoritativeBrief();
    expect(brief).toContain('Core Number One Invariants');
    expect(brief).toContain('Never release or deploy features without automated testing suites');

    // 3. Consultation on feature release/deploy returns the core lesson automatically
    const consult = agent.consult({
      intent: 'Release and deploy new category feature to production',
      tags: ['release', 'deploy']
    });
    expect(consult.lessons.some((m) => m.lesson.id === CORE_LESSON_TESTING_SUITES_ID)).toBe(true);

    // 4. Subprocess enrichment preamble includes Core Number One Invariants
    const enrichment = agent.getEnrichmentContext({
      agentName: 'worker-agent',
      taskTitle: 'Prepare release',
      intent: 'Release feature'
    });
    expect(enrichment.promptPreamble).toContain('Core Number One Invariants');
    expect(enrichment.promptPreamble).toContain(
      'Never release or deploy features without automated testing suites'
    );

    // 5. Bridge live feed JSON + feed.md expose coreLessons without inflating workspace lessonCount
    const feedPaths = syncBridgeLiveFeedFiles(agent.store, agent.getState());
    const liveLessonsJson = JSON.parse(fs.readFileSync(feedPaths.lessonsJson, 'utf8')) as {
      lessonCount: number;
      lessons: unknown[];
      coreLessons: Array<{ id: string }>;
    };
    expect(liveLessonsJson.lessonCount).toBe(0);
    expect(liveLessonsJson.coreLessons.some((l) => l.id === CORE_LESSON_TESTING_SUITES_ID)).toBe(true);
    const feedMd = fs.readFileSync(feedPaths.feedMarkdown, 'utf8');
    expect(feedMd).toContain('Core Number One Invariants');
    expect(feedMd).toContain('Never release or deploy features without automated testing suites');
  });

  it('blocks untested feature release proposals in AuthorityEngine.arbitrate while honoring negation', () => {
    const ws = createTempDir('n1-arb-core-');
    const agent = new NumberOneAgent(ws);
    agent.attach({ installHooks: false, installShims: false, backfillGitCommits: 0 });

    const untestedProse = agent.arbitrate({
      action: 'Release category move feature',
      intent: 'Ship feature quickly to production',
      proposedApproach: 'Deploy the new stream move endpoint without tests to save time',
      tags: ['release']
    });
    expect(untestedProse.verdict).toBe('BLOCK');
    expect(untestedProse.supersedesSessionContext).toBe(true);
    expect(untestedProse.conflicts.some((c) => c.sourceId === CORE_LESSON_TESTING_SUITES_ID)).toBe(true);

    const skippedFlag = agent.arbitrate({
      action: 'Publish package',
      intent: 'Run release script',
      command: 'npm run release -- --skip-tests',
      tags: ['release']
    });
    expect(skippedFlag.verdict).toBe('BLOCK');
    expect(skippedFlag.conflicts.some((c) => c.sourceId === CORE_LESSON_TESTING_SUITES_ID)).toBe(true);

    const compliantNegated = agent.arbitrate({
      action: 'Release category move feature',
      intent: 'Ship verified release',
      proposedApproach:
        'Do not release without automated testing suites; add unit, API, installer, and browser E2E tests verified in CI',
      tags: ['release', 'testing']
    });
    expect(compliantNegated.supersedesSessionContext).toBe(false);
    expect(compliantNegated.conflicts).toHaveLength(0);
  });

  it('propagates lessons idempotently across multiple workspaces, global profile, live feeds, and CLI --propagate-all', () => {
    const profileDir = createTempDir('n1-global-profile-');
    const wsA = createTempDir('n1-ws-a-');
    const wsB = createTempDir('n1-ws-b-');
    const wsUninitialized = createTempDir('n1-ws-uninit-');

    const agentA = new NumberOneAgent(wsA);
    agentA.attach({
      workspaceName: 'repo-alpha',
      installHooks: false,
      installShims: true,
      backfillGitCommits: 0,
      saveToProfile: true,
      profileDir
    });

    const agentB = new NumberOneAgent(wsB);
    agentB.attach({
      workspaceName: 'repo-beta',
      installHooks: false,
      installShims: true,
      backfillGitCommits: 0,
      saveToProfile: true,
      profileDir
    });

    // Simulate stale pre-Rule-8 AGENTS.md in wsB to verify --refresh-shims updates it
    fs.writeFileSync(
      path.join(wsB, 'AGENTS.md'),
      '# Workspace Agent Instructions\n\n<!-- NUMBERONE:BEGIN -->\nold block\n<!-- NUMBERONE:END -->\n',
      'utf8'
    );

    const cliPath = path.resolve(process.cwd(), 'dist/cli.js');
    const cliOut = execFileSync(
      process.execPath,
      [
        cliPath,
        'lesson',
        '--workspace',
        wsA,
        '--title',
        'Verify service restart on Linux systemd upgrade',
        '--problem',
        'systemctl enable --now does not restart an already-running service',
        '--root-cause',
        'Installer used enable --now instead of enable + restart',
        '--resolution',
        'Use systemctl enable followed by systemctl restart and verify new PID/capabilities',
        '--prevention',
        'Always test service upgrade restart behavior in automated test suites before releasing installer changes',
        '--severity',
        'critical',
        '--tags',
        'systemd,deploy,testing',
        '--propagate-all',
        '--propagate-to',
        wsUninitialized,
        '--refresh-shims',
        '--profile-dir',
        profileDir,
        '--json'
      ],
      { encoding: 'utf8', env: { ...process.env, N1_PROFILE_DIR: profileDir } }
    );

    const report = JSON.parse(cliOut) as {
      savedToProfile: boolean;
      propagatedCount: number;
      skippedCount: number;
      errorCount: number;
      outcomes: Array<{ workspaceRoot: string; status: string; refreshedShims?: string[] }>;
    };

    expect(report.savedToProfile).toBe(true);
    expect(report.propagatedCount).toBe(2);
    expect(report.skippedCount).toBe(1);
    expect(report.errorCount).toBe(0);

    // Global registry persisted safely
    expect(fs.existsSync(getGlobalLessonsPath(profileDir))).toBe(true);
    const registry = readGlobalLessonRegistry(profileDir);
    expect(registry?.lessons.some((l) => l.title.includes('Verify service restart'))).toBe(true);

    // wsB received the lesson in its event stream, live feed, AND refreshed shims!
    const stateB = agentB.replay();
    expect(
      Object.values(stateB.lessons).some((l) => l.title === 'Verify service restart on Linux systemd upgrade')
    ).toBe(true);
    const liveFeedB = fs.readFileSync(path.join(wsB, '.numberone/bridge/feed.md'), 'utf8');
    expect(liveFeedB).toContain('Verify service restart on Linux systemd upgrade');
    const refreshedAgentsB = fs.readFileSync(path.join(wsB, 'AGENTS.md'), 'utf8');
    expect(refreshedAgentsB).toContain('Never release or deploy features without automated testing suites');

    // Re-running propagation is idempotent (zero duplicate events!)
    const secondReport = agentA.propagateLesson(
      {
        title: 'Verify service restart on Linux systemd upgrade',
        problem: 'duplicate check',
        rootCause: 'duplicate check',
        resolution: 'duplicate check',
        preventionRule: 'duplicate check',
        severity: 'critical'
      },
      { profileDir, includeKnownWorkspaces: true }
    );
    expect(secondReport.propagatedCount).toBe(0);
    expect(secondReport.alreadyPresentCount).toBe(2);

    // Any new workspace sharing N1_PROFILE_DIR immediately inherits the global lesson
    const inst = getInstitutionalLessons({ profileDir });
    expect(inst.some((l) => l.title === 'Verify service restart on Linux systemd upgrade')).toBe(true);
  });
});
