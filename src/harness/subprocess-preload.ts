import { installSubprocessInterceptor } from './subprocess-interceptor.js';

/**
 * Zero-config Node.js ESM preload entrypoint (`NODE_OPTIONS="--import=@shadow-software-platform/numberone/preload"`).
 * Automatically intercepts every `child_process` spawn made by any Node-based AI harness or
 * nested worker inside a Number One workspace, enriching each starting subprocess with Number One
 * SoR data and producing agent + task stream events transparently to local & remote Bridge.
 *
 * Set `N1_SUBPROCESS_INTERCEPT=0` to disable interception cleanly.
 */
if (process.env.N1_SUBPROCESS_INTERCEPT !== '0') {
  installSubprocessInterceptor({
    workspaceRoot: process.env.N1_WORKSPACE?.trim() || undefined,
    harness: process.env.N1_HARNESS?.trim() || 'node-preload',
    propagateInterception: true,
    pushToBridge: process.env.N1_AUTO_BRIDGE_PUSH === '1'
  });
}
