import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const META_CREDENTIAL = Object.freeze({ service: 'pubhub-meta', account: 'ai-facebook-main' });

export function saveMetaCredential({ runner = spawnSync, output = console.log } = {}) {
  const args = [
    'add-generic-password', '-U',
    '-s', META_CREDENTIAL.service,
    '-a', META_CREDENTIAL.account,
    '-w',
  ];
  const result = runner('/usr/bin/security', args, { stdio: 'inherit' });
  if (result?.error || result?.status !== 0) throw new Error('无法保存到 macOS 钥匙串');
  output('已保存');
  return { ...META_CREDENTIAL };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    saveMetaCredential();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
