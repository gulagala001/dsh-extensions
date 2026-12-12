import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import manifest from '../package.json' with { type: 'json' };
import { Extensions } from '../src/service.mjs';
import * as client from '../src/client/api.mjs';
import { normalizeServer, serializeServer } from '../src/mcp.mjs';

// 8da38171. The installed variant supplies the version, including the host suffix.
test('catalog identifies the running package independently of workspace count', async () => {
  for (const count of [0, 1, 30]) {
    const scopes = Array.from({ length: count }, (_, i) => ({ id: 'w' + i }));
    const row = await Extensions.prototype.read.call({ scopes: () => scopes }, '/state');
    assert.equal(row.version, manifest.version);
    assert.deepEqual(row.scopes, scopes);
  }
});

// 1b71f23b. Updates replace transport-specific fields, leaving unknown
// metadata and the meaning of the selected transport intact.
test('MCP transport changes preserve extra fields without leaking stale connection settings', () => {
  const forms = [{ command: 'fixture', args: ['a', 'b'], cwd: '/local' },
    { type: 'streamable-http', url: 'https://test.invalid/mcp' }, { type: 'sse', url: 'https://test.invalid/events' }];
  for (const before of forms) for (const next of forms) for (const value of [0, false, null, '', ['中文'], { id: 4 }]) {
    const old = { ...before, note: value, disabledTools: ['unused'] };
    const base = structuredClone(old), server = normalizeServer('local', next);
    const result = serializeServer(server, old);
    assert.deepEqual(result.note, value);
    assert.deepEqual(normalizeServer('local', result), server);
    assert.deepEqual(result, serializeServer(server, result));
    assert.deepEqual(old, base);
    for (const key of server.transport === 'stdio' ? ['url', 'headers'] : ['command', 'args', 'env', 'cwd'])
      assert(!Object.hasOwn(result, key));
  }
});

test('unreadable success or missing write confirmation cannot close an editor', async t => {
  const replies = ['', 'null', '[]', '<html>', '{}', '{"ok":false}', '{"ok":true}'];
  t.mock.method(globalThis, 'fetch', async () => new Response(replies.shift(), { status: 200 }));
  while (replies.length > 1) await assert.rejects(client.api('/commands', { action: 'save' }), { code: 'invalid-response' });
  assert.deepEqual(await client.api('/commands', { action: 'save' }), { ok: true });
});

test('opening applications coalesce one read and retry a transient startup failure', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => ++count === 1 ? new Response('', { status: 503 })
    : Response.json({ apps: ['cursor', 'finder', 'vscode', 'explorer'] }));
  const first = await Promise.all(Array.from({ length: 12 }, client.openers));
  assert.equal(count, 1);
  assert(first.every(row => row.files === null && row.editor === null));
  const recovered = await Promise.all(Array.from({ length: 12 }, client.openers));
  assert.equal(count, 2);
  assert(recovered.every(row => row.files === 'finder' && row.editor === 'vscode' && row.editorName === 'VS Code'));
});

// 2735e16e, 68e60dc5, a0ed28fd. A view owns its reads until superseded
// or unmounted. Late successes and failures cannot populate another view.
test('scope changes retire outstanding reads, including resolution after abort', async () => {
  for (const path of ['/state', '/skills', '/mcp', '/instructions/file', '/commands', '/hooks']) {
    for (const mask of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const pending = [];
      const resource = client.resource(signal => {
        const gate = Promise.withResolvers();
        pending.push({ ...gate, signal });
        return gate.promise;
      });
      const observations = [];
      const unsubscribe = resource.subscribe(() => observations.push(resource.getSnapshot()));
      const later = resource.subscribe(() => {});
      assert.equal(pending.length, 1);
      await resource.reload({ idleOnly: true });
      assert.equal(pending.length, 1);
      const reload = resource.reload();
      assert.equal(pending[0].signal.aborted, true);
      assert.equal(pending[1].signal.aborted, false);
      const finishOld = () => mask & 1 ? pending[0].reject(Error('old ' + path)) : pending[0].resolve('old');
      if (mask & 2) finishOld();
      pending[1].resolve('fresh ' + path);
      assert.equal(await reload, 'fresh ' + path);
      if (!(mask & 2)) finishOld();
      await tick();
      assert.equal(resource.getSnapshot().data, 'fresh ' + path);
      const silent = resource.reload({ quiet: true });
      pending[2].reject(Error('transient'));
      await silent;
      assert.equal(resource.getSnapshot().data, 'fresh ' + path);
      assert.match(resource.getSnapshot().error.message, /transient/);
      const last = resource.reload();
      unsubscribe();
      assert.equal(pending[3].signal.aborted, false);
      later();
      assert.equal(pending[3].signal.aborted, true);
      const before = observations.length;
      await resource.reload();
      assert.equal(pending.length, 4);
      const release = resource.subscribe(() => observations.push(resource.getSnapshot()));
      assert.equal(resource.getSnapshot().data, null);
      if (mask & 4) pending[3].reject(Error('retired'));
      else pending[3].resolve('retired');
      await last;
      assert.equal(observations.length, before + 1);
      assert.equal(resource.getSnapshot().data, null);
      release();
      assert(pending[4].signal.aborted);
      pending[4].resolve('closed');
    }
  }
});
