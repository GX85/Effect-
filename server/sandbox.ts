/**
 * Where people's commands run. The server owner runs commands directly (it is their machine).
 * Everyone else runs inside bubblewrap: the whole system read-only, only their project
 * writable, the server's data folder hidden, its own process list. Where bubblewrap cannot
 * work (it needs user namespaces), other people get no commands at all, and the studio says so.
 */
import { spawnSync } from 'node:child_process';
import type { ExecPolicy } from '../engine/tools.ts';
import { LIMITS, type User } from './accounts.ts';

/** Never handed to commands or terminals: provider keys, the access token, the server's secret. */
const SECRET = /(KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH)/i;
export function cleanEnv(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET.test(k)));
}

function probe(): boolean {
  if (process.env.EFFECT_SANDBOX === 'off') return false;
  const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-user', '--unshare-pid', '--die-with-parent', 'true'], { timeout: 5000 });
  return r.status === 0;
}
export const SANDBOX = probe();

export function sandboxArgv(argv: string[], projectDir: string, dataDir: string): string[] {
  return [
    'bwrap',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--tmpfs', '/root',
    // Hide every project and the server's own files, then give back just this project.
    '--tmpfs', dataDir,
    '--bind', projectDir, projectDir,
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--die-with-parent',
    '--setenv', 'HOME', '/tmp',
    '--chdir', projectDir,
    ...argv,
  ];
}

/** The exec policy for one person acting in one project. */
export function execFor(user: User, projectDir: string, dataDir: string): ExecPolicy {
  if (user.role === 'owner') return { allowed: true, env: cleanEnv() };
  if (!SANDBOX)
    return {
      allowed: false,
      reason: 'Команды и терминал на этом сервере есть только у владельца: здесь не работает песочница (bubblewrap). Файлы агент создаёт и правит как обычно.',
    };
  return { allowed: true, env: cleanEnv(), maxSeconds: LIMITS.commandSeconds, wrap: (argv) => sandboxArgv(argv, projectDir, dataDir) };
}
