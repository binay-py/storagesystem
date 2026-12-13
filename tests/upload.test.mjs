// node tests/upload.test.mjs
// runs the real worker against schema.sql on an in-memory sqlite, with telegram
// faked at the network edge. needs node 22.5+ for node:sqlite.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
import worker from '../src/worker.js';

const root = new URL('..', import.meta.url);
const TOKEN = 'a'.repeat(64);
const GCM = 16;

function makeEnv() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('schema.sql', root), 'utf8'));
  // the slice of the D1 api the worker uses
  const prepare = (query) => {
    const s = (args) => ({
      first: async () => sql.prepare(query).get(...args) ?? null,
      all: async () => ({ results: sql.prepare(query).all(...args) }),
      run: async () => sql.prepare(query).run(...args),
    });
    return { bind: (...args) => s(args), ...s([]) };
  };
  return {
    sql,
    TG_CHAT_ID: '-100',
    TG_BOT_TOKEN: 'x',
    DB: { prepare, batch: async (list) => { for (const p of list) await p.run(); } },
    ASSETS: { fetch: () => new Response('asset') },
  };
}

function fakeTelegram() {
  const tg = { sent: [], deleted: [], nextReply: [], shortBy: 0 };
  let message = 100;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('/deleteMessage')) {
      tg.deleted.push(Number(new URL(u).searchParams.get('message_id')));
      return Response.json({ ok: true });
    }
    if (u.includes('/sendDocument')) {
      const queued = tg.nextReply.shift();
      if (queued) return Response.json(queued);
      const doc = opts.body.get('document');
      const id = ++message;
      tg.sent.push(id);
      return Response.json({ ok: true, result: { message_id: id, document: { file_id: `f${id}`, file_size: doc.size - tg.shortBy } } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  return tg;
}

const call = async (env, method, path, body, headers = {}) => {
  const isBytes = body instanceof Uint8Array;
  const res = await worker.fetch(new Request(`https://x/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body && !isBytes ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? (isBytes ? body : JSON.stringify(body)) : undefined,
  }), env);
  return { status: res.status, data: await res.json() };
};

const sha = async (bytes) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

// a file of two pieces, as the client would describe it
const newFile = (env, over = {}) => call(env, 'POST', '/files', {
  nameEnc: 'n', nameIv: 'i', mime: 'video/mp4', size: 20, chunkCount: 2, contentHash: 'meta:abc', ...over,
});
const piece = (n) => new Uint8Array(n).fill(7);
const put = (env, id, idx, bytes, headers) => call(env, 'PUT', `/files/${id}/chunks/${idx}?iv=iv`, bytes, headers);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

await test('a finished upload needs every byte, not just every piece', async () => {
  const env = makeEnv(); fakeTelegram();
  const { data: { id } } = await newFile(env);
  await put(env, id, 0, piece(10 + GCM));
  assert.strictEqual((await call(env, 'POST', `/files/${id}/complete`)).status, 409, 'one piece missing');
  await put(env, id, 1, piece(5 + GCM));
  const short = await call(env, 'POST', `/files/${id}/complete`);
  assert.strictEqual(short.status, 409, 'right number of pieces, wrong number of bytes');
  assert.match(short.data.error, /bytes/);
  await put(env, id, 1, piece(10 + GCM));
  assert.strictEqual((await call(env, 'POST', `/files/${id}/complete`)).status, 200);
});

await test('a damaged piece is refused before telegram gets it', async () => {
  const env = makeEnv(); const tg = fakeTelegram();
  const { data: { id } } = await newFile(env);
  const bytes = piece(26);
  const bad = await put(env, id, 0, bytes, { 'x-chunk-sha256': 'f'.repeat(64) });
  assert.strictEqual(bad.status, 422);
  assert.strictEqual(tg.sent.length, 0);
  assert.strictEqual((await put(env, id, 0, bytes, { 'x-chunk-sha256': await sha(bytes) })).status, 200);
  assert.strictEqual(tg.sent.length, 1);
});

await test('a short store at telegram fails the piece and removes it', async () => {
  const env = makeEnv(); const tg = fakeTelegram();
  const { data: { id } } = await newFile(env);
  tg.shortBy = 3;
  const res = await put(env, id, 0, piece(26));
  assert.strictEqual(res.status, 502, 'retryable');
  assert.deepStrictEqual(tg.deleted, tg.sent, 'nothing left behind');
  const { data } = await call(env, 'GET', `/files/resume?hash=meta:abc&size=20&chunks=2`);
  assert.deepStrictEqual(data.done, [], 'and it is not counted as done');
});

await test('telegram asking to slow down reaches the client', async () => {
  const env = makeEnv(); const tg = fakeTelegram();
  const { data: { id } } = await newFile(env);
  tg.nextReply.push({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } });
  const res = await put(env, id, 0, piece(26));
  assert.strictEqual(res.status, 429);
  assert.strictEqual(res.data.retryAfter, 7);
  tg.nextReply.push({ ok: false, error_code: 400, description: 'bad' });
  assert.strictEqual((await put(env, id, 0, piece(26))).status, 500, 'other failures stay what they were');
});

await test('resume finds this file only, and says what it already has', async () => {
  const env = makeEnv(); fakeTelegram();
  const { data: { id } } = await newFile(env);
  await put(env, id, 1, piece(26));
  const hit = await call(env, 'GET', '/files/resume?hash=meta:abc&size=20&chunks=2');
  assert.strictEqual(hit.data.id, id);
  assert.deepStrictEqual(hit.data.done, [1]);
  for (const q of ['hash=meta:other&size=20&chunks=2', 'hash=meta:abc&size=21&chunks=2', 'hash=meta:abc&size=20&chunks=3']) {
    assert.strictEqual((await call(env, 'GET', `/files/resume?${q}`)).data.id, null, q);
  }
  await put(env, id, 0, piece(26));
  await call(env, 'POST', `/files/${id}/complete`);
  assert.strictEqual((await call(env, 'GET', '/files/resume?hash=meta:abc&size=20&chunks=2')).data.id, null, 'a finished file is not resumed');
});

await test("resume never reaches another key's upload", async () => {
  const env = makeEnv(); fakeTelegram();
  await newFile(env);
  const other = await worker.fetch(new Request('https://x/api/files/resume?hash=meta:abc&size=20&chunks=2', {
    headers: { authorization: `Bearer ${'b'.repeat(64)}` },
  }), env);
  assert.strictEqual((await other.json()).id, null);
});

await test('a retry replaces the stored piece and frees the old message', async () => {
  const env = makeEnv(); const tg = fakeTelegram();
  const { data: { id } } = await newFile(env);
  await put(env, id, 0, piece(26));
  await put(env, id, 0, piece(26));
  assert.deepStrictEqual(tg.deleted, [tg.sent[0]]);
  assert.strictEqual(env.sql.prepare('SELECT COUNT(*) AS n FROM chunks').get().n, 1);
});

await test('a piece past the end of the file is refused', async () => {
  const env = makeEnv(); fakeTelegram();
  const { data: { id } } = await newFile(env);
  assert.strictEqual((await put(env, id, 2, piece(26))).status, 400);
});

await test('cleanup takes only old unfinished uploads, a few at a time', async () => {
  const env = makeEnv(); const tg = fakeTelegram();
  const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const { data: { id } } = await newFile(env, { contentHash: `meta:${i}` });
    await put(env, id, 0, piece(26));
    env.sql.prepare('UPDATE files SET created_at = ? WHERE id = ?').run(old, id);
    ids.push(id);
  }
  const fresh = (await newFile(env, { contentHash: 'meta:fresh' })).data.id;
  const finished = (await newFile(env, { contentHash: 'meta:done', size: 10, chunkCount: 1 })).data.id;
  await put(env, finished, 0, piece(10 + GCM));
  await call(env, 'POST', `/files/${finished}/complete`);
  env.sql.prepare('UPDATE files SET created_at = ? WHERE id = ?').run(old, finished);

  assert.strictEqual((await call(env, 'POST', '/files/cleanup')).data.removed, 3);
  assert.strictEqual((await call(env, 'POST', '/files/cleanup')).data.removed, 2);
  assert.strictEqual((await call(env, 'POST', '/files/cleanup')).data.removed, 0);
  const left = env.sql.prepare('SELECT id FROM files').all().map((r) => r.id).sort();
  assert.deepStrictEqual(left, [fresh, finished].sort(), 'a recent upload and a finished one both stay');
  assert.strictEqual(tg.deleted.length, 5, 'and telegram lets go of what was removed');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
