import { chmodSync, copyFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const source = resolve('config/accounts.example.json');
const target = resolve('config/accounts.local.json');

if (existsSync(target)) {
  console.log('config/accounts.local.json 已存在，未覆盖。');
} else {
  copyFileSync(source, target);
  chmodSync(target, 0o600);
  console.log('已生成 config/accounts.local.json，权限 600。');
}
