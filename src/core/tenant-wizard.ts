import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import {
  DEFAULT_CATEGORY_SLUG,
  listProfileTenants,
  normalizeBridgeUrl,
  normalizePrincipalId,
  parseCategoryInput,
  resolveWorkspaceTopology,
  slugifyBridgeSlug,
  titleizeSlug
} from './tenant.js';
import { NumberOneConfig } from './types.js';

export interface TenantWizardOptions {
  workspaceRoot: string;
  defaultWorkspaceName: string;
  existingConfig?: NumberOneConfig | null;
  profileDir?: string;
  env?: NodeJS.ProcessEnv;
  input?: Readable;
  output?: Writable;
}

export interface TenantWizardResult {
  workspaceName: string;
  tenant: string;
  tenantName: string;
  tenantDescription: string;
  ownerId: string;
  categories: string[];
  primaryCategory: string;
  bridgeUrl?: string;
  saveToProfile: boolean;
  setAsDefaultProfileTenant: boolean;
}

interface BufferedPrompter {
  ask: (label: string, defaultValue?: string) => Promise<string>;
  close: () => void;
}

function createBufferedPrompter(input: Readable, output: Writable): BufferedPrompter {
  const rl = createInterface({ input, output, terminal: Boolean((input as { isTTY?: boolean }).isTTY) });
  const queue: string[] = [];
  let waiting: ((line: string) => void) | null = null;
  let closed = false;

  rl.on('line', (line) => {
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(line);
    } else {
      queue.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve('');
    }
  });

  const nextLine = (): Promise<string> => {
    if (queue.length > 0) {
      return Promise.resolve(queue.shift()!);
    }
    if (closed) {
      return Promise.resolve('');
    }
    return new Promise<string>((resolve) => {
      waiting = resolve;
    });
  };

  return {
    async ask(label: string, defaultValue?: string): Promise<string> {
      const prompt = defaultValue ? `${label} [${defaultValue}]: ` : `${label}: `;
      output.write(prompt);
      const answer = (await nextLine()).trim();
      return answer || defaultValue || '';
    },
    close(): void {
      rl.close();
    }
  };
}

/**
 * Interactive CLI wizard (`n1 attach --interactive` / `n1 init --interactive`) that guides
 * an operator through choosing or creating a Tenant, Categories (Bridge Groups), Owner, and
 * optional user-level profile defaults (`~/.numberone/profile.json`).
 */
export async function runInteractiveTenantWizard(
  options: TenantWizardOptions
): Promise<TenantWizardResult> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const env = options.env ?? process.env;

  const profileSummary = listProfileTenants(options.profileDir, env);
  const baseline = resolveWorkspaceTopology({
    workspaceRoot: options.workspaceRoot,
    workspaceName: options.defaultWorkspaceName,
    existingConfig: options.existingConfig,
    profileDir: options.profileDir,
    env
  });

  const prompter = createBufferedPrompter(input, output);
  const ask = (label: string, defaultValue?: string) => prompter.ask(label, defaultValue);
  try {
    output.write('\nNumber One — Tenant & Categories Setup (NumberOne Bridge Ready)\n');
    output.write('----------------------------------------------------------------\n');

    if (profileSummary.tenants.length > 0) {
      output.write('Saved profile tenants:\n');
      for (const entry of profileSummary.tenants) {
        const isDef = profileSummary.defaultTenant === entry.tenant.slug ? ' (default)' : '';
        const catList = entry.categories.map((c) => c.slug).join(', ');
        output.write(`  - ${entry.tenant.slug} (${entry.tenant.name})${isDef} — categories: ${catList}\n`);
      }
      output.write('\n');
    }

    const workspaceName = await ask('Workspace / stream name', options.defaultWorkspaceName);

    const rawTenant = await ask('Tenant slug (or new tenant name)', baseline.tenant.slug);
    const tenantSlug = slugifyBridgeSlug(rawTenant, baseline.tenant.slug);

    const matchedProfile = profileSummary.tenants.find((t) => t.tenant.slug === tenantSlug);
    const suggestedTenantName =
      matchedProfile?.tenant.name ??
      (tenantSlug === baseline.tenant.slug ? baseline.tenant.name : titleizeSlug(tenantSlug));

    const tenantName = await ask('Tenant display name', suggestedTenantName);

    const suggestedTenantDesc =
      matchedProfile?.tenant.description ??
      (tenantSlug === baseline.tenant.slug ? baseline.tenant.description : '');
    const tenantDescription = await ask(
      'Tenant description (optional)',
      suggestedTenantDesc || undefined
    );

    const suggestedOwner =
      matchedProfile?.tenant.ownerId ?? baseline.tenant.ownerId;
    const rawOwner = await ask('Owner principal ID (e.g. user:alice)', suggestedOwner);
    const ownerId = normalizePrincipalId(rawOwner);

    const suggestedCategories = (
      matchedProfile?.categories ?? baseline.categories
    )
      .map((c) => c.slug)
      .join(', ');

    const rawCategories = await ask(
      'Categories / Bridge Groups (comma-separated; supports slug or slug:Name)',
      suggestedCategories || DEFAULT_CATEGORY_SLUG
    );

    const categories = rawCategories
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const effectiveCategories = categories.length > 0 ? categories : [DEFAULT_CATEGORY_SLUG];

    const parsedCategorySlugs = Array.from(
      new Set(effectiveCategories.map((c) => parseCategoryInput(c, ownerId).slug))
    );

    let primaryCategory = parsedCategorySlugs[0]!;
    if (parsedCategorySlugs.length > 1) {
      const defaultPrimary =
        matchedProfile?.defaultCategory &&
        parsedCategorySlugs.includes(matchedProfile.defaultCategory)
          ? matchedProfile.defaultCategory
          : parsedCategorySlugs[0]!;
      const rawPrimary = await ask(
        `Primary category / Bridge Group (${parsedCategorySlugs.join(' | ')})`,
        defaultPrimary
      );
      primaryCategory = slugifyBridgeSlug(rawPrimary, defaultPrimary);
    }

    const rawBridgeUrl = await ask(
      'NumberOne Bridge URL (optional, e.g. http://127.0.0.1:8080)',
      matchedProfile?.bridgeUrl ?? baseline.bridgeUrl ?? undefined
    );
    const bridgeUrl = rawBridgeUrl ? normalizeBridgeUrl(rawBridgeUrl) : undefined;

    const saveAns = (
      await ask(
        'Save tenant & categories to user profile (~/.numberone/profile.json) for future workspaces? (Y/n)',
        'Y'
      )
    ).toLowerCase();
    const saveToProfile = saveAns === 'y' || saveAns === 'yes';

    let setAsDefaultProfileTenant = false;
    if (saveToProfile) {
      const defAns = (
        await ask('Set as default profile tenant for future workspaces? (Y/n)', 'Y')
      ).toLowerCase();
      setAsDefaultProfileTenant = defAns === 'y' || defAns === 'yes';
    }

    output.write('\n');

    return {
      workspaceName,
      tenant: tenantSlug,
      tenantName,
      tenantDescription,
      ownerId,
      categories: effectiveCategories,
      primaryCategory,
      ...(bridgeUrl ? { bridgeUrl } : {}),
      saveToProfile,
      setAsDefaultProfileTenant
    };
  } finally {
    prompter.close();
  }
}
