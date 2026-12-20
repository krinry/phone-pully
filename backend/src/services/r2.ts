import { AwsClient } from 'aws4fetch';
import type { Env } from '../env';

export const MAX_THUMB_SIZE = 512 * 1024;
export const MAX_FULL_SIZE = 50 * 1024 * 1024;
export const SIGNED_URL_SECONDS = 300;
export const FULL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function objectKey(parentId: string, deviceId: string, sourceHash: string, variant: 'thumb' | 'full', uploadId: string): string {
  // Do not permit caller-controlled IDs to introduce additional path segments.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(parentId) || !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId) ||
      !/^[a-f0-9]{64}$/.test(sourceHash) || !/^[a-f0-9-]{36}$/.test(uploadId)) throw new Error('Invalid object key components');
  return `${parentId}/${deviceId}/${variant === 'thumb' ? 'thumbs' : 'downloads'}/${sourceHash}/${uploadId}`;
}
function bucketUrl(env: Env, key: string, ttl = SIGNED_URL_SECONDS): URL {
  if (!/^[a-f0-9]{32}$/.test(env.R2_ACCOUNT_ID) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.R2_BUCKET_NAME) ||
      !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) throw new Error('Invalid R2 configuration');
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  url.pathname = '/' + [env.R2_BUCKET_NAME, ...key.split('/')].map(encodeURIComponent).join('/');
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > SIGNED_URL_SECONDS) throw new Error('Invalid signed URL lifetime');
  url.searchParams.set('X-Amz-Expires', String(ttl));
  return url;
}
function signer(env: Env): AwsClient {
  return new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' });
}
export async function presignPut(env: Env, key: string, mime: string, size: number): Promise<{ url: string; headers: Record<string, string> }> {
  const headers = { 'Content-Type': mime, 'Content-Length': String(size) };
  const req = await signer(env).sign(bucketUrl(env, key), { method: 'PUT', headers,
    // aws4fetch otherwise excludes both Content-Type and Content-Length.
    aws: { signQuery: true, allHeaders: true } });
  return { url: req.url, headers };
}
export async function presignGet(env: Env, key: string, ttl = SIGNED_URL_SECONDS, downloadFilename?: string): Promise<string> {
  const url = bucketUrl(env, key, ttl);
  if (downloadFilename) {
    const safeName = downloadFilename.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'download';
    url.searchParams.set('response-content-disposition', `attachment; filename="${safeName}"`);
  }
  return (await signer(env).sign(url, { method: 'GET', aws: { signQuery: true } })).url;
}
