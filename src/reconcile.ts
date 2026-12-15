import type { Env } from './types';
import * as store from './store';
import * as s3 from './s3';
import { HttpError, json } from './util';
import { requireAdmin } from './roles';

/**
 * 存储体检：把「D1 说这里有啥」和「R2 里真有啥」对一遍。
 *
 * 两边的偏差各是一种事故：
 *   - orphan（R2 有、D1 没引用）：删文件/删会话时对象没删掉，纯占额度。
 *   - missing（D1 有引用、R2 没有）：分片丢了，文件看着 ready 其实打不开。
 */

export interface AuditResult {
  accountId: number;
  name: string;
  bucket: string;
  enabled: number;
  capacityBytes: number;
  usedBytes: number;
  /** R2 里真实存在的对象 */
  r2Objects: number;
  r2Bytes: number;
  /** D1 引用的对象 */
  refObjects: number;
  refBytes: number;
  orphans: { key: string; size: number; lastModified: string }[];
  orphanCount: number;
  orphanBytes: number;
  missingCount: number;
  missingKeys: string[];
  /** R2 实占 - D1 记账 */
  driftBytes: number;
  err?: string;
}

export async function auditAccount(env: Env, accountId: number, limit = 200): Promise<AuditResult> {
  const acct = await store.getAccount(env, accountId);
  if (!acct) throw new HttpError(404, '账号不存在');

  const { results } = await env.DB.prepare('SELECT object_key, size FROM chunks WHERE account_id = ?')
    .bind(accountId)
    .all<any>();
  const ref = new Map<string, number>();
  for (const r of results as any[]) ref.set(String(r.object_key), Number(r.size || 0));
  const refBytes = [...ref.values()].reduce((a, b) => a + b, 0);

  // blobs 是内容仓库本身：就算某条 chunk 行已经删了，只要 blob 还在引用里就不算孤儿
  const { results: blobRows } = await env.DB.prepare('SELECT object_key FROM blobs WHERE account_id = ?')
    .bind(accountId)
    .all<any>();
  const keep = new Set<string>(ref.keys());
  for (const r of blobRows as any[]) keep.add(String(r.object_key));

  const base: AuditResult = {
    accountId,
    name: String(acct.name),
    bucket: String(acct.bucket),
    enabled: Number(acct.enabled),
    capacityBytes: Number(acct.capacity_bytes),
    usedBytes: Number(acct.used_bytes),
    r2Objects: 0,
    r2Bytes: 0,
    refObjects: ref.size,
    refBytes,
    orphans: [],
    orphanCount: 0,
    orphanBytes: 0,
    missingCount: 0,
    missingKeys: [],
    driftBytes: 0,
  };

  let objs: s3.R2ObjectInfo[];
  try {
    objs = await s3.s3List(acct);
  } catch (e: any) {
    return { ...base, err: e?.message || String(e) };
  }

  const present = new Set(objs.map((o) => o.key));
  const orphans = objs.filter((o) => !keep.has(o.key));
  const missing = [...ref.keys()].filter((k) => !present.has(k));

  return {
    ...base,
    r2Objects: objs.length,
    r2Bytes: objs.reduce((a, o) => a + o.size, 0),
    orphans: orphans
      .sort((a, b) => b.size - a.size)
      .slice(0, Math.max(1, Math.min(1000, limit))),
    orphanCount: orphans.length,
    orphanBytes: orphans.reduce((a, o) => a + o.size, 0),
    missingCount: missing.length,
    missingKeys: missing.slice(0, 20),
    driftBytes: objs.reduce((a, o) => a + o.size, 0) - refBytes,
  };
}

/**
 * 清理孤儿对象：只删「R2 里有、chunks 表完全没引用」的键。
 * 清理完顺手把 accounts.used_bytes 按 chunks 重算一遍（记账跟着事实走）。
 */
export async function gcAccount(
  env: Env,
  accountId: number,
  opts: { delete: boolean; max: number },
): Promise<AuditResult & { deleted: number; deletedBytes: number; frozen: boolean }> {
  const audit = await auditAccount(env, accountId, 1000);
  if (audit.err) return { ...audit, deleted: 0, deletedBytes: 0, frozen: true };

  let deleted = 0;
  let deletedBytes = 0;
  if (opts.delete) {
    const acct = await store.getAccount(env, accountId);
    if (!acct) throw new HttpError(404, '账号不存在');
    const budget = Math.max(1, Math.min(500, opts.max));
    // 年龄闸门：一小时内的新对象不动，避免误删正在写、chunks 行还没落库的分片
    const fresh = Date.now() - 3600 * 1000;
    for (const o of audit.orphans.slice(0, budget)) {
      const ts = Date.parse(o.lastModified || '');
      if (Number.isFinite(ts) && ts > fresh) continue;
      try {
        await s3.s3Delete(acct, o.key);
        deleted += 1;
        deletedBytes += o.size;
      } catch {
        /* 单个对象删失败不影响整轮，下一轮还会再看到它 */
      }
    }
  }

  // 记账对齐：以 chunks 表为准
  const sum = await env.DB.prepare('SELECT COALESCE(SUM(size),0) AS b FROM chunks WHERE account_id = ?')
    .bind(accountId)
    .first<any>();
  await env.DB.prepare('UPDATE accounts SET used_bytes = ? WHERE id = ?')
    .bind(Number(sum?.b || 0), accountId)
    .run();

  return { ...audit, deleted, deletedBytes, frozen: false };
}

/** GET /api/accounts/:id/audit?limit=200 —— 只看不动 */
export async function auditHandler(req: Request, env: Env, id: number): Promise<Response> {
  await requireAdmin(req, env);
  const url = new URL(req.url);
  const limit = Number(url.searchParams.get('limit') || 200);
  const r = await auditAccount(env, id, limit);
  return json({ ok: !r.err, ...r });
}

/** POST /api/accounts/:id/gc {delete:true,max:200} —— 真删孤儿（默认只算不删） */
export async function gcHandler(req: Request, env: Env, id: number): Promise<Response> {
  await requireAdmin(req, env);
  const b = await req.json<any>().catch(() => ({}));
  const r = await gcAccount(env, id, {
    delete: b?.delete === true,
    max: Number(b?.max || 200),
  });
  return json({ ok: !r.err, ...r });
}

/**
 * 运维旁路：GET/POST /api/audit/:id，凭 x-audit-key 头（等于 env.AUDIT_KEY）。
 * 没配 AUDIT_KEY 就整体关闭，不接受任何请求。
 */
function keyOk(req: Request, env: Env): boolean {
  const k = String((env as any).AUDIT_KEY || '');
  if (!k) return false;
  return (req.headers.get('x-audit-key') || '') === k;
}

export async function auditByKeyHandler(req: Request, env: Env, id: number): Promise<Response> {
  if (!keyOk(req, env)) throw new HttpError(404, 'not found');
  const url = new URL(req.url);
  if (req.method === 'GET') {
    const r = await auditAccount(env, id, Number(url.searchParams.get('limit') || 200));
    return json({ ok: !r.err, ...r });
  }
  const b = await req.json<any>().catch(() => ({}));
  const r = await gcAccount(env, id, { delete: b?.delete === true, max: Number(b?.max || 200) });
  return json({ ok: !r.err, ...r });
}

export interface SweepResult {
  accounts: number;
  orphans: number;
  missing: number;
  deleted: number;
  deletedBytes: number;
  errors: number;
  at: string;
}

/**
 * 定时对账：把每个启用账号都体检一遍，孤儿超过 0 就按年龄闸门清掉。
 * 删除路径里 s3Delete 失败是被吞掉的（不能让一次删除失败卡住用户操作），
 * 所以真正保证「文件删了桶里也删了」的是这里——每小时跑一次，漏下的当场补删。
 */
export async function sweepStorage(
  env: Env,
  opts: { delete?: boolean; maxPerAccount?: number } = {},
): Promise<SweepResult> {
  const doDelete = opts.delete !== false;
  const max = Math.max(1, Math.min(500, opts.maxPerAccount ?? 100));
  const out: SweepResult = {
    accounts: 0,
    orphans: 0,
    missing: 0,
    deleted: 0,
    deletedBytes: 0,
    errors: 0,
    at: new Date().toISOString(),
  };
  const { results } = await env.DB.prepare('SELECT id FROM accounts WHERE enabled = 1 ORDER BY id').all<any>();
  for (const row of results as any[]) {
    const id = Number(row.id);
    try {
      const r = await gcAccount(env, id, { delete: doDelete, max });
      out.accounts += 1;
      out.orphans += r.orphanCount;
      out.missing += r.missingCount;
      out.deleted += r.deleted;
      out.deletedBytes += r.deletedBytes;
    } catch {
      out.errors += 1;
    }
  }
  return out;
}

/** 一次把所有账号都体检一遍（运维旁路用）；POST {delete:true} 直接跑一轮对账 */
export async function auditAllByKeyHandler(req: Request, env: Env): Promise<Response> {
  if (!keyOk(req, env)) throw new HttpError(404, 'not found');
  if (req.method === 'POST') {
    const b = await req.json<any>().catch(() => ({}));
    const r = await sweepStorage(env, { delete: b?.delete === true, maxPerAccount: Number(b?.max || 100) });
    return json({ ok: true, sweep: r });
  }
  const { results } = await env.DB.prepare('SELECT id FROM accounts ORDER BY id').all<any>();
  const out = [];
  for (const row of results as any[]) {
    out.push(await auditAccount(env, Number(row.id), 20));
  }
  return json({ ok: true, accounts: out });
}
