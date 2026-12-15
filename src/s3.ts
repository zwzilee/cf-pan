import { AwsClient } from 'aws4fetch';
import type { Account } from './types';

/**
 * 跨账号访问 R2：Worker 的 R2 binding 只能读「同一个账号」，所以池子里
 * 别的账号必须走 S3 兼容 API（aws4fetch 签名）。endpoint 形如：
 *   https://<account_id>.r2.cloudflarestorage.com/<bucket>/<key>
 */

const clients = new Map<string, AwsClient>();

function clientFor(a: Account): AwsClient {
  let c = clients.get(a.access_key_id);
  if (!c) {
    c = new AwsClient({
      accessKeyId: a.access_key_id,
      secretAccessKey: a.secret_access_key,
      service: 's3',
      region: 'auto',
    });
    clients.set(a.access_key_id, c);
  }
  return c;
}

function objectUrl(a: Account, key: string): string {
  const encoded = key.split('/').map(encodeURIComponent).join('/');
  return `https://${a.account_id}.r2.cloudflarestorage.com/${a.bucket}/${encoded}`;
}

export async function s3Put(a: Account, key: string, body: ArrayBuffer): Promise<{ etag: string }> {
  const res = await clientFor(a).fetch(objectUrl(a, key), {
    method: 'PUT',
    body,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  if (!res.ok) throw new Error(`S3 PUT ${res.status}: ${await res.text()}`);
  return { etag: res.headers.get('ETag') || '' };
}

export async function s3Get(a: Account, key: string, range?: [number, number]): Promise<Response> {
  const headers: Record<string, string> = {};
  if (range) headers['Range'] = `bytes=${range[0]}-${range[1]}`;
  const res = await clientFor(a).fetch(objectUrl(a, key), { method: 'GET', headers });
  if (!res.ok && res.status !== 206) throw new Error(`S3 GET ${res.status}`);
  return res;
}

export async function s3Delete(a: Account, key: string): Promise<void> {
  const res = await clientFor(a).fetch(objectUrl(a, key), { method: 'DELETE' });
  if (!res.ok && res.status !== 204) throw new Error(`S3 DELETE ${res.status}`);
}

/** 连通性自检：HEAD 一下桶 */
export async function s3HeadBucket(a: Account): Promise<boolean> {
  const res = await clientFor(a).fetch(`https://${a.account_id}.r2.cloudflarestorage.com/${a.bucket}`, {
    method: 'HEAD',
  });
  return res.ok;
}

export interface R2ObjectInfo {
  key: string;
  size: number;
  lastModified: string;
}

/**
 * 列出整个桶的对象（ListObjectsV2 自动翻页）。
 * 只给体检/清理孤儿用，别在请求主链路上随手调。
 */
export async function s3List(a: Account, maxPages = 50): Promise<R2ObjectInfo[]> {
  const out: R2ObjectInfo[] = [];
  let token = '';
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`https://${a.account_id}.r2.cloudflarestorage.com/${encodeURIComponent(a.bucket)}`);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('max-keys', '1000');
    if (token) url.searchParams.set('continuation-token', token);
    const res = await clientFor(a).fetch(url.toString());
    if (!res.ok) throw new Error(`S3 LIST ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const blk = m[1];
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(blk)?.[1];
      if (!key) continue;
      out.push({
        key: decodeXml(key),
        size: Number(/<Size>(\d+)<\/Size>/.exec(blk)?.[1] || 0),
        lastModified: /<LastModified>([\s\S]*?)<\/LastModified>/.exec(blk)?.[1] || '',
      });
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) break;
    token = decodeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] || '');
    if (!token) break;
  }
  return out;
}

function decodeXml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}
