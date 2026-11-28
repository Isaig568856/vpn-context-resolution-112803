// 引擎集成测试：所有 HTTP 都打到真实的回环对端，时间由虚拟时钟驱动。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VirtualClock } from '../src/clock.mjs';
import { Device } from '../src/engine.mjs';
import { ScriptedTransport } from '../src/transport.mjs';
import { createSimulator } from '../src/drill/simulator.mjs';
import { loadLab } from '../src/drill/run.mjs';
import { startPeers } from '../fixtures/peer.mjs';

const lab = await loadLab();

async function harness(faults = new Map(), startAt = 30) {
  const clock = new VirtualClock(startAt);
  const peers = await startPeers();
  const { scripts, simLog } = createSimulator(lab, peers, clock, faults);
  const transport = new ScriptedTransport(peers.url, clock, peers, scripts);
  const device = await Device.start(
    lab, transport, structuredClone(lab.contexts[0]), clock,
  );
  return {
    clock, peers, device, simLog,
    async close() { await peers.close(); },
  };
}

const auditTypes = (device) => device.audit.map((event) => event.type);
const auditOf = (device, type) => device.audit.filter((event) => event.type === type);

test('别名跨场馆：duty 在 west 命名空间前被拒，且不向 west-dns 发查询', async () => {
  const h = await harness();
  try {
    const result = await h.device.lookup('duty', 'status.ops.guide.example');
    const query = h.device.queryStatus(result.queryId);
    assert.equal(query.status, 'dead');
    assert.equal(query.reason, 'app-scope-denied');
    const failure = h.device.audit.find((event) =>
      event.type === 'lookup-failed' && event.queryId === result.queryId);
    assert.equal(failure.cnameTarget, 'svc.edge.guide.example');
    // east-dns 收到了首跳，west-dns 从未收到 duty 的查询。
    assert.equal(
      h.peers.received('east-dns').filter((m) => m.kind === 'lookup').length, 1,
    );
    assert.equal(
      h.peers.received('west-dns').filter((m) => m.app === 'duty').length, 0,
    );
  } finally {
    await h.close();
  }
});

test('regional 走完整 east→west 别名链，两段材料分别记录来源与有效期', async () => {
  const h = await harness();
  try {
    const result = await h.device.lookup('regional', 'status.ops.guide.example');
    const query = h.device.queryStatus(result.queryId);
    assert.equal(query.status, 'resolved');
    const resolution = h.device.resolutionStatus(query.resolutionId);
    assert.equal(resolution.address, '192.0.2.32');
    assert.equal(resolution.finalNetwork, 'tun-west');
    assert.equal(resolution.segments.length, 2);
    assert.deepEqual(
      resolution.segments.map((s) => s.sourceResolver),
      ['east-dns', 'west-dns'],
    );
    // CNAME ttl 25（30+25=55），A ttl 11（30+11=41），链有效期取最短。
    assert.equal(
      Math.min(...resolution.segments.map((s) => s.expiresAt)), 41,
    );
    // 两个解析方各收到一次真实回环请求。
    assert.equal(h.peers.received('east-dns').length, 1);
    assert.equal(h.peers.received('west-dns').length, 1);
  } finally {
    await h.close();
  }
});

test('同一地址的三个来源各自独立，转发携带不同授权材料', async () => {
  const h = await harness();
  try {
    const regional = await h.device.lookup('regional', 'status.ops.guide.example');
    const ticket = await h.device.lookup('duty', 'ticket.ops.guide.example');
    const guide = await h.device.lookup('guide', 'show.guide.example');

    const rRes = h.device.resolutionStatus(
      h.device.queryStatus(regional.queryId).resolutionId);
    const tRes = h.device.resolutionStatus(
      h.device.queryStatus(ticket.queryId).resolutionId);
    const gRes = h.device.resolutionStatus(
      h.device.queryStatus(guide.queryId).resolutionId);

    assert.equal(rRes.address, tRes.address);
    assert.equal(tRes.address, gRes.address);
    assert.notEqual(rRes.id, tRes.id);
    assert.notEqual(tRes.id, gRes.id);
    assert.equal(rRes.finalNetwork, 'tun-west');
    assert.equal(tRes.finalNetwork, 'tun-east');
    assert.equal(gRes.finalNetwork, 'wifi');

    const f1 = await h.device.forward('regional', rRes, 'svc-a');
    const f2 = await h.device.forward('duty', tRes, 'svc-b');
    const f3 = await h.device.forward('guide', gRes, 'svc-c');
    assert.ok(f1.ok && f2.ok && f3.ok);
    assert.deepEqual(
      [f1.ticketId, f2.ticketId, f3.ticketId].sort(),
      [...new Set([f1.ticketId, f2.ticketId, f3.ticketId])].sort(),
    );
    const received = {
      west: h.peers.received('west-forward'),
      east: h.peers.received('east-forward'),
      pub: h.peers.received('public-forward'),
    };
    assert.equal(received.west.length, 1);
    assert.equal(received.east.length, 1);
    assert.equal(received.pub.length, 1);
    // 转发方实际收到的工作带有完整解析材料。
    assert.equal(received.west[0].evidence.segments.length, 2);
    assert.equal(received.east[0].address, '192.0.2.32');
    assert.equal(received.pub[0].app, 'guide');
  } finally {
    await h.close();
  }
});

test('切到 cell：east 结果被持有、west-only 票据可继续、公开转发被暂缓', async () => {
  const h = await harness();
  try {
    const ticket = await h.device.lookup('duty', 'ticket.ops.guide.example');
    // regional 的跨场馆链经过 east+west 两条隧道；另取 west-only 名称，
    // 用来验证“承载网络始终有效时票据可继续”。
    const westOnly = await h.device.lookup('regional', 'svc.edge.guide.example');
    const guide = await h.device.lookup('guide', 'show.guide.example');
    const tRes = h.device.resolutionStatus(
      h.device.queryStatus(ticket.queryId).resolutionId);
    const wRes = h.device.resolutionStatus(
      h.device.queryStatus(westOnly.queryId).resolutionId);
    const gRes = h.device.resolutionStatus(
      h.device.queryStatus(guide.queryId).resolutionId);

    const established = await h.device.forward('regional', wRes, 'before-switch');
    assert.ok(established.ok);

    // 在任何 TTL 到期前切换到 cell（east 断、west 在）。
    await h.clock.advance(4000);
    await h.device.applyContext({
      at: 34, revision: 8, physical: 'cell', tunnels: ['west'],
    });

    // east 承载的结果被持有；跨场馆链因含 east 段同样被持有。
    assert.equal(h.device.resolutionStatus(tRes.id).status, 'held');
    assert.equal(
      h.device.resolutionStatus(tRes.id).reason, 'tunnel-unavailable');
    // west-only 结果的承载网络始终有效，保持 active。
    assert.equal(h.device.resolutionStatus(wRes.id).status, 'active');

    const blocked = await h.device.forward('duty', tRes, 'after-switch');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'tunnel-unavailable');
    // 物理网络离开 wifi 后，公开解析结果同样被持有。
    assert.equal(h.device.resolutionStatus(gRes.id).status, 'held');
    const publicBlocked = await h.device.forward('guide', gRes, 'public-on-cell');
    assert.equal(publicBlocked.reason, 'tunnel-unavailable');

    // west 路径始终有效，同一票据可继续用于新请求；只有消失过的路径才作废。
    const reused = await h.device.forward('regional', wRes, 'new-request');
    assert.ok(reused.ok);
    assert.equal(reused.ticketId, established.ticketId);
    assert.ok(auditOf(h.device, 'ticket-reused')
      .some((event) => event.ticketId === established.ticketId));
    assert.equal(h.peers.received('public-dns')
      .filter((m) => m.name?.includes('ops.guide.example')).length, 0);
  } finally {
    await h.close();
  }
});

// 构造带延迟的脚本：应答在虚拟时钟推进 delayMs 后才安排，
// 期间测试可以切换网络上下文，从而确定性地制造“迟到应答”。
function delayedScripts(lab, peers, clock, actorId, delayMs) {
  const { scripts } = createSimulator(lab, peers, clock, new Map());
  const original = scripts.get(actorId).beforeDeliver;
  scripts.get(actorId).beforeDeliver = async (control, message) => {
    await clock.sleep(delayMs);
    original(control, message);
  };
  return scripts;
}

test('迟到的地址交给新网络前被隔离：隧道已断即拒绝且不产生结果', async () => {
  const h = await harness();
  try {
    const scripts = delayedScripts(lab, h.peers, h.clock, 'east-dns', 5000);
    const transport = new ScriptedTransport(h.peers.url, h.clock, h.peers, scripts);
    const device = await Device.start(
      lab, transport, structuredClone(lab.contexts[0]), h.clock,
    );

    // 查询在虚拟时间 5 秒后才收到应答；先切换到 east 已断的 cell 上下文。
    const pending = device.lookup('duty', 'ticket.ops.guide.example');
    await h.clock.advance(5000);
    await device.applyContext(structuredClone(lab.contexts[1]));
    const result = await pending;

    const query = device.queryStatus(result.queryId);
    assert.equal(query.status, 'dead');
    assert.equal(query.reason, 'tunnel-unavailable');
    assert.ok(auditOf(device, 'lookup-failed')
      .some((event) => event.reason === 'tunnel-unavailable' && event.late === true));
    // 迟到结果没有生成任何解析结果，也没有转发。
    assert.equal(device.resolutions.size, 0);
    await device.applyContext(structuredClone(lab.contexts[2]));
    assert.equal(
      h.peers.received('east-forward').filter((m) => m.kind === 'forward').length, 0,
    );
  } finally {
    await h.close();
  }
});

test('迟到但路径仍有效的应答经重确认后可用', async () => {
  const h = await harness();
  try {
    const scripts = delayedScripts(lab, h.peers, h.clock, 'west-dns', 2000);
    const transport = new ScriptedTransport(h.peers.url, h.clock, h.peers, scripts);
    const device = await Device.start(
      lab, transport, structuredClone(lab.contexts[0]), h.clock,
    );

    // west-only 名称：切换到 cell 后 west 隧道仍在，网络身份不变，
    // 只是 revision 变化——用于验证迟到应答的重确认路径。
    const pending = device.lookup('regional', 'svc.edge.guide.example');
    await h.clock.advance(2000);
    await device.applyContext({
      at: 32, revision: 8, physical: 'cell', tunnels: ['west'],
    });
    const result = await pending;

    const query = device.queryStatus(result.queryId);
    assert.equal(query.status, 'resolved');
    assert.ok(auditTypes(device).includes('late-answer-revalidated'));
    const resolution = device.resolutionStatus(query.resolutionId);
    const forward = await device.forward('regional', resolution, 'late-but-valid');
    assert.ok(forward.ok);
    assert.equal(
      h.peers.received('west-forward').filter((m) => m.kind === 'forward').length, 1,
    );
  } finally {
    await h.close();
  }
});

test('TTL 到期后解析结果不可转发；隧道恢复且未过期时自动恢复', async () => {
  const h = await harness();
  try {
    const result = await h.device.lookup('duty', 'ticket.ops.guide.example');
    const resolution = h.device.resolutionStatus(
      h.device.queryStatus(result.queryId).resolutionId);
    // east A 记录 ttl 16，30+16=46 到期。
    await h.clock.advance(16000);
    const expired = await h.device.forward('duty', resolution, 'too-late');
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, 'ttl-expired');

    // 另一条结果验证隧道恢复：先断开再恢复（未过 TTL）。
    const fresh = await h.device.lookup('guide', 'show.guide.example');
    const publicResolution = h.device.resolutionStatus(
      h.device.queryStatus(fresh.queryId).resolutionId);
    await h.device.applyContext({
      at: 47, revision: 20, physical: 'cell', tunnels: ['east', 'west'],
    });
    assert.equal(h.device.resolutionStatus(publicResolution.id).status, 'held');
    await h.device.applyContext({
      at: 48, revision: 21, physical: 'wifi', tunnels: ['east', 'west'],
    });
    assert.equal(h.device.resolutionStatus(publicResolution.id).status, 'active');
    assert.ok(auditTypes(h.device).includes('resolution-restored'));
  } finally {
    await h.close();
  }
});

test('解析方断连：查询标记 answer-lost，不产生结果也不转投公开方', async () => {
  const faults = new Map([['east-dns', { failOnce: 'disconnect' }]]);
  const h = await harness(faults);
  try {
    const result = await h.device.lookup('duty', 'ticket.ops.guide.example');
    const query = h.device.queryStatus(result.queryId);
    assert.equal(query.status, 'dead');
    assert.equal(query.reason, 'answer-lost');
    assert.equal(h.device.resolutions.size, 0);
    assert.equal(
      h.peers.received('public-dns').filter((m) => m.kind === 'lookup').length, 0,
    );
  } finally {
    await h.close();
  }
});

test('对端代际变化：409 后自动刷新代际并重提成功', async () => {
  const h = await harness();
  try {
    // 在引擎读取过代际之后、发查询之前，让 east-dns 现场变化（代际+1）。
    h.peers.publish('east-dns', { context: 'east', notice: 'policy-refresh' });
    const result = await h.device.lookup('duty', 'ticket.ops.guide.example');
    const query = h.device.queryStatus(result.queryId);
    assert.equal(query.status, 'resolved');
    // 对端实际只收到一条 lookup（409 的那条未入消息列表）。
    const lookups = h.peers.received('east-dns')
      .filter((m) => m.kind === 'lookup');
    assert.equal(lookups.length, 1);
  } finally {
    await h.close();
  }
});

test('未登记名称与应用越权在本地被拒，不产生任何对端请求', async () => {
  const h = await harness();
  try {
    const unknown = await h.device.lookup('guide', 'host.unknown.example');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reason, 'name-unregistered');
    const denied = await h.device.lookup('guide', 'ticket.ops.guide.example');
    assert.equal(denied.reason, 'app-scope-denied');
    for (const actor of ['public-dns', 'east-dns', 'west-dns']) {
      assert.equal(h.peers.received(actor).length, 0);
    }
  } finally {
    await h.close();
  }
});

test('转发在途期间路径变化：响应被拒且票据标记 path-changed', async () => {
  const h = await harness();
  try {
    const { scripts } = createSimulator(lab, h.peers, h.clock, new Map());
    const original = scripts.get('east-forward').beforeDeliver;
    scripts.get('east-forward').beforeDeliver = async (control, message) => {
      await h.clock.sleep(3000);
      original(control, message);
    };
    const transport = new ScriptedTransport(h.peers.url, h.clock, h.peers, scripts);
    const device = await Device.start(
      lab, transport, structuredClone(lab.contexts[0]), h.clock,
    );
    const lookup = await device.lookup('duty', 'ticket.ops.guide.example');
    const resolution = device.resolutionStatus(
      device.queryStatus(lookup.queryId).resolutionId);
    const pending = device.forward('duty', resolution, 'in-flight');
    await h.clock.advance(3000);
    await device.applyContext({
      at: 33, revision: 8, physical: 'cell', tunnels: ['west'],
    });
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'path-changed');
    assert.ok(result.ticketId, '失败结果应带回票据编号');
    assert.equal(device.tickets[result.ticketId].status, 'path-changed');
  } finally {
    await h.close();
  }
});
