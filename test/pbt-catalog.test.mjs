import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Mcp, normalizeServer, serializeServer } from '../src/mcp.mjs';
import { configRevision, checkRevision, fileRevision } from '../src/edit-revision.mjs';
import { trimTo, writeAtomic } from '../src/common.mjs';
import { splitFrontmatter, updateFrontmatter } from '../src/frontmatter.mjs';
import { expandTemplate } from '../src/commands.mjs';

const temporary = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dshx-properties-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
};

// 4c927898, 4babf321, 8f58076a. A stale edit cannot overwrite a newer
// revision. An interrupted commit cannot leave an unpublished sibling.
test('revision preconditions preserve the exact winner and collect abandoned writes', async t => {
  const dir = await temporary(t), file = join(dir, 'item.md');
  for (const value of ['', 'first', '汉字😀', 'a\r\nb', '---\nkey: 1\n---']) {
    const before = await fileRevision(file);
    await writeAtomic(file, value, async () => checkRevision(before, await fileRevision(file)));
    const current = await fileRevision(file);
    assert.notEqual(before, current);
    for (const stale of [undefined, before]) await assert.rejects(
      writeAtomic(file, 'not submitted', async () => checkRevision(stale, await fileRevision(file))),
      { code: stale ? 'edit-conflict' : 'edit-revision-required' });
    await assert.rejects(writeAtomic(file, 'duplicate', undefined, true), { code: 'edit-conflict' });
    assert.equal(await readFile(file, 'utf8'), value);
    assert.deepEqual(await readdir(dir), ['item.md']);
  }
});

test('frontmatter edits preserve CRLF, the entire body and one header even when the original mapping was empty', () => {
  for (const newline of ['\n', '\r\n']) for (const body of ['', '\n', '---\nbody', '😀\n---\n# title\n', 'a\r\nb']) {
    for (const lines of [[], [''], ['# keep', 'old: 1']]) {
      const original = ['---', ...lines, '---', body].join(newline);
      const before = splitFrontmatter(original);
      assert.equal(before.body, body);
      assert.notEqual(before.data, null);
      const first = updateFrontmatter(original, { title: 'a: $1', active: true });
      assert(first.startsWith('---' + newline));
      assert.equal(splitFrontmatter(first).body, body);
      assert.equal(splitFrontmatter(first).data.title, 'a: $1');
      assert.equal(updateFrontmatter(first, { title: 'a: $1', active: true }), first);
      if (lines.length > 1) assert(first.includes('# keep'));
    }
  }
  for (const entry of ['- list', 'scalar', 'true']) {
    const content = '---\n' + entry + '\n---\nbody';
    for (const parse of [splitFrontmatter, text => updateFrontmatter(text, { key: 'value' })])
      assert.throws(() => parse(content), { code: 'invalid-frontmatter' });
  }
});

// dfe5b66d. Substitution never interprets a dollar sequence supplied as data.
test('command arguments stay literal, and truncation preserves Unicode boundaries', () => {
  for (const token of ['$1', '$&', '$ARGUMENTS', 'ab', '😀', '中文']) {
    const args = '"' + token + ' one" two';
    assert.equal(expandTemplate('x $2 / $1 / $ARGUMENTS', args), 'x two / ' + token + ' one / ' + args);
    assert.equal(expandTemplate('body', args), 'body\n\nARGUMENTS: ' + args);
    const value = token.repeat(11);
    for (let limit = 0; limit <= value.length + 1; limit++) {
      const shortened = trimTo(value, limit);
      assert(shortened.isWellFormed());
      if (limit >= value.length) assert.equal(shortened, value);
      else assert(value.startsWith(shortened.slice(0, -1)) && shortened.endsWith('…'));
    }
  }
});

// 175d8f49, 54b14664. Config ordering and restrictions do not define a
// transport. A genuine change in endpoint still retires the old record.
test('semantic configuration changes alone trigger MCP replacement and transient reads retry', async t => {
  const dir = await temporary(t), file = join(dir, 'mcp.json');
  const mcp = new Mcp({ effect() {}, get() {} }, { dsh: dir });
  t.after(() => mcp.close());
  const save = server => writeFile(file, JSON.stringify({ mcpServers: { fixture: server } }));
  const base = { type: 'sse', url: 'https://fixture.invalid/events', headers: { first: 'a', second: 'b' } };
  await save(base);
  const read = mcp.readDocument.bind(mcp);
  mcp.readDocument = async () => { throw Error('transient'); };
  await mcp.sync(); assert.match(mcp.fileError, /transient/);
  mcp.readDocument = read;
  await mcp.sync(); assert.equal(mcp.fileError, null);
  const first = mcp.records.get('fixture');
  assert(first);
  const reordered = { url: base.url, headers: { second: 'b', first: 'a' }, type: 'sse' };
  assert.equal(configRevision(reordered), configRevision(base));
  await save({ ...reordered, disabledTools: ['x', 'x'] });
  await mcp.sync({ force: true });
  assert.equal(mcp.records.get('fixture'), first);
  assert.deepEqual(mcp.servers.get('fixture').disabledTools, ['x']);
  await save({ ...base, url: base.url + '/new' });
  await mcp.sync({ force: true });
  assert.notEqual(mcp.records.get('fixture'), first);
});

test('MCP projections preserve exact namespace matches independently of tool and server order', async t => {
  const dir = await temporary(t);
  const all = ['srv', 'srv_', 'srv__docs', 'srv___docs', 'other'];
  for (let mask = 1; mask < 1 << all.length; mask++) {
    const selected = all.filter((_, i) => mask & (1 << i));
    const registry = all.flatMap(name => ['a', 'b', 'sub__tool'].map(key => ({ name: 'mcp__' + name + '__' + key, description: key })));
    if (mask & 1) registry.reverse();
    let reads = 0;
    const tools = { schemas: () => { reads++; return registry; } };
    const mcp = new Mcp({ effect() {}, get: id => id === 'tools' ? tools : undefined }, { dsh: dir });
    try {
      for (const name of selected) {
        const raw = { command: 'fixture', args: ['one', 'two'], disabledTools: ['gone', 'gone'], note: 'preserve' };
        const server = normalizeServer(name, raw);
        const serialized = serializeServer(server, raw);
        assert.equal(serialized.note, raw.note);
        assert.deepEqual(normalizeServer(name, serialized), server);
        mcp.servers.set(name, server);
        mcp.records.set(name, { status: 'connected' });
        mcp.toolCache.set(name, [{ name: 'gone', description: 'remember' }]);
      }
      mcp.observeTools();
      assert.equal(reads, 1);
      for (const name of selected) {
        const prefix = 'mcp__' + name + '__';
        const expected = registry.filter(row => row.name.startsWith(prefix)).map(row => row.name.slice(prefix.length)).concat('gone');
        assert.deepEqual(mcp.toolCache.get(name).map(row => row.name), expected.sort((a, b) => a.localeCompare(b)));
      }
    } finally {
      clearTimeout(mcp.cacheTimer); mcp.cacheTimer = undefined;
      mcp.records.clear();
      await mcp.close();
    }
  }
});
