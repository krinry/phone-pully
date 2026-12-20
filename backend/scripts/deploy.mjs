import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const dbId = process.env.D1_DATABASE_ID?.trim();
if (!dbId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dbId)) {
  console.error('Error: Set D1_DATABASE_ID env var to a valid D1 database UUID before deploying.');
  process.exit(1);
}

const sourcePath = resolve('wrangler.jsonc');
const tempPath = resolve('.wrangler.deploy.json');
const raw = readFileSync(sourcePath, 'utf8');
const config = JSON.parse(raw);

if (Array.isArray(config.d1_databases)) {
  config.d1_databases = config.d1_databases.map((db) =>
    db.binding === 'DB' ? { ...db, database_id: dbId } : db
  );
}
if (process.env.R2_BUCKET_NAME?.trim()) {
  const bucket = process.env.R2_BUCKET_NAME.trim();
  config.vars = { ...(config.vars || {}), R2_BUCKET_NAME: bucket };
  if (Array.isArray(config.r2_buckets)) {
    config.r2_buckets = config.r2_buckets.map((b) =>
      b.binding === 'MEDIA_BUCKET' ? { ...b, bucket_name: bucket } : b
    );
  }
}

writeFileSync(tempPath, JSON.stringify(config, null, 2), 'utf8');
try {
  execFileSync('npx', ['wrangler', 'deploy', '--config', tempPath], { stdio: 'inherit' });
} finally {
  try {
    unlinkSync(tempPath);
  } catch {
    // ignore cleanup failure
  }
}
