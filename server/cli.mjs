#!/usr/bin/env node
import { openDatabase } from './db.mjs';
import { scanDirectory } from './assets.mjs';
import { syncAccounts } from './businesses.mjs';
import { seedDemo } from './demo.mjs';
import { importTradeMeta } from './importers/trade-meta-records.mjs';
import { importYoutube } from './importers/youtube-uploads.mjs';
import { importMaitianDemo } from './importers/maitian-demo.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

function has(name) {
  return process.argv.includes(name);
}

function output(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const command = process.argv[2];
  const db = openDatabase();
  try {
    syncAccounts(db);
    if (command === 'demo') {
      output({ command: 'demo', ...seedDemo(db), database: process.env.PUBHUB_DB || 'data/publish-hub.sqlite3' });
      return;
    }
    if (command === 'scan') {
      const directory = process.argv[3];
      const business = option('--business');
      if (!directory || !business) throw new Error('用法：npm run scan -- <目录> --business <id> [--apply]');
      const results = await scanDirectory(db, directory, business, { apply: has('--apply') });
      output({ command: 'scan', dryRun: !has('--apply'), directory, business, results });
      return;
    }
    if (command === 'import') {
      const source = process.argv[3];
      const apply = has('--apply');
      const customPath = option('--path');
      if (!['trade-meta', 'youtube', 'maitian-demo'].includes(source)) throw new Error('用法：npm run import -- <trade-meta|youtube|maitian-demo> [--path 路径] [--apply]');
      const summary = source === 'trade-meta'
        ? importTradeMeta(db, { directory: customPath || undefined, apply })
        : source === 'youtube'
          ? importYoutube(db, { path: customPath || undefined, apply })
          : importMaitianDemo(db, { path: customPath || undefined, apply });
      output(summary);
      return;
    }
    throw new Error('用法：node server/cli.mjs <demo|scan|import>');
  } finally {
    db.close();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
