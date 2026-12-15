// 列出某个 R2 桶里的全部对象（S3 兼容 API + SigV4），输出 JSON 到 stdout
import { AwsClient } from 'aws4fetch';

const [accountId, bucket, accessKeyId, secretAccessKey] = process.argv.slice(2);
if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
  console.error('usage: node r2-ls.mjs <accountId> <bucket> <accessKeyId> <secretAccessKey>');
  process.exit(2);
}

const client = new AwsClient({ accessKeyId, secretAccessKey, region: 'auto', service: 's3' });
const base = `https://${accountId}.r2.cloudflarestorage.com/${bucket}`;

const objects = [];
let token = null;
for (let page = 0; page < 100; page++) {
  const url = new URL(base);
  url.searchParams.set('list-type', '2');
  url.searchParams.set('max-keys', '1000');
  if (token) url.searchParams.set('continuation-token', token);
  const res = await client.fetch(url.toString());
  if (!res.ok) {
    console.error('list failed', res.status, await res.text());
    process.exit(1);
  }
  const xml = await res.text();
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const blk = m[1];
    const key = (blk.match(/<Key>([\s\S]*?)<\/Key>/) || [])[1];
    const size = Number((blk.match(/<Size>(\d+)<\/Size>/) || [])[1] || 0);
    const lm = (blk.match(/<LastModified>([\s\S]*?)<\/LastModified>/) || [])[1] || '';
    if (key) objects.push({ key: key.replace(/&amp;/g, '&'), size, lm });
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  if (!truncated) break;
  token = (xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/) || [])[1];
  if (!token) break;
}

console.log(JSON.stringify({ bucket, accountId, count: objects.length, bytes: objects.reduce((a, o) => a + o.size, 0), objects }));
