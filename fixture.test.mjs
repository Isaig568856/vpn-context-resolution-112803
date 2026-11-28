import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const lab = JSON.parse(await readFile(new URL('./fixtures/lab.json', import.meta.url), 'utf8'));

test('内部别名可跨授权后缀，三个来源的合成地址会重合', () => {
  const alias = lab.records.find((record) => record.kind === 'CNAME');
  const target = lab.records.find((record) => record.name === alias.value);
  assert.notEqual(target.actor, alias.actor);
  assert.equal(lab.records.filter((record) => record.value === target.value).length, 3);
  assert.ok(lab.contexts[0].tunnels.includes('east'));
  assert.ok(!lab.contexts[1].tunnels.includes('east'));
});

import { startPeers } from './fixtures/peer.mjs';

test('真实回环请求可区分对端收件、现场状态变化和响应丢失', async () => {
  const peers = await startPeers();
  const id = Object.keys(lab.actors)[0];
  const endpoint = peers.url + '/actors/' + id;
  const send = (message) => fetch(endpoint + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  });
  try {
    const first = await (await fetch(endpoint)).json();
    assert.deepEqual(first.state, lab.actors[id]);
    const message = { id: 'message-1', kind: 'check', ifGeneration: first.generation };
    const accepted = await send(message);
    assert.equal(accepted.status, 202);
    assert.equal((await (await fetch(endpoint)).json()).generation, first.generation);

    peers.nextReply(id, { disconnect: true, state: { visible: true } });
    await assert.rejects(send({ ...message, id: 'message-2' }));
    const after = await (await fetch(endpoint)).json();
    assert.equal(after.generation, first.generation + 1);
    assert.deepEqual(after.state, { visible: true });
    assert.equal((await send({ ...message, id: 'message-stale' })).status, 409);
    assert.deepEqual(peers.received(id).map((entry) => entry.id), ['message-1', 'message-2']);
  } finally {
    await peers.close();
  }
});
