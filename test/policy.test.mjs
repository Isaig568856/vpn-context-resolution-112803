import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appAuthorized,
  chainLive,
  decideFollow,
  decideForward,
  decideLookup,
  forwarderForNetwork,
  matchNamespace,
  networkActive,
  normalizeName,
  resolverFor,
} from '../src/policy.mjs';
import { loadLab } from '../src/drill/run.mjs';

const lab = await loadLab();
const ctxWifi = lab.contexts[0];
const ctxCell = lab.contexts[1];

test('名称归一化：大小写不敏感，根点可省略，非法名称被拒', () => {
  assert.equal(normalizeName('Show.Guide.Example.'), 'show.guide.example');
  assert.throws(() => normalizeName('.'));
  assert.throws(() => normalizeName('a..example'));
});

test('命名空间按 DNS 标签做最具体后缀匹配', () => {
  assert.equal(matchNamespace(lab.namespaces, 'show.guide.example').scope, 'public');
  // ops.guide.example 比 guide.example 更具体。
  assert.equal(matchNamespace(lab.namespaces, 'status.ops.guide.example').scope, 'east');
  assert.equal(matchNamespace(lab.namespaces, 'svc.edge.guide.example').scope, 'west');
  // 标签边界：notguide.example 不是 guide.example 的子后缀。
  assert.equal(matchNamespace(lab.namespaces, 'host.notguide.example'), null);
  assert.equal(matchNamespace(lab.namespaces, 'unknown.example.net'), null);
});

test('应用授权按登记范围判断', () => {
  assert.equal(appAuthorized(lab, 'guide', 'public'), true);
  assert.equal(appAuthorized(lab, 'guide', 'east'), false);
  assert.equal(appAuthorized(lab, 'duty', 'west'), false);
  assert.equal(appAuthorized(lab, 'regional', 'west'), true);
  assert.equal(appAuthorized(lab, 'ghost', 'public'), false);
});

test('解析方与转发方通过对端登记状态反查', () => {
  assert.equal(resolverFor(lab, 'east'), 'east-dns');
  assert.equal(resolverFor(lab, 'public'), 'public-dns');
  assert.equal(forwarderForNetwork(lab, 'tun-west'), 'west-forward');
  assert.equal(forwarderForNetwork(lab, 'wifi'), 'public-forward');
  assert.equal(forwarderForNetwork(lab, 'cell'), null);
});

test('查询决策：公开与内部解析方随网络上下文变化', () => {
  const onWifi = decideLookup(lab, ctxWifi, 'guide', 'show.guide.example');
  assert.deepEqual(
    { ok: onWifi.ok, resolver: onWifi.resolver, network: onWifi.network },
    { ok: true, resolver: 'public-dns', network: 'wifi' },
  );
  const internal = decideLookup(lab, ctxWifi, 'duty', 'status.ops.guide.example');
  assert.deepEqual(
    { ok: internal.ok, resolver: internal.resolver, network: internal.network },
    { ok: true, resolver: 'east-dns', network: 'tun-east' },
  );
  // cell 上下文没有 east 隧道。
  const noTunnel = decideLookup(lab, ctxCell, 'duty', 'status.ops.guide.example');
  assert.equal(noTunnel.ok, false);
  assert.equal(noTunnel.reason, 'tunnel-unavailable');
  // west 仍可用。
  const west = decideLookup(lab, ctxCell, 'regional', 'svc.edge.guide.example');
  assert.equal(west.ok, true);
  assert.equal(west.network, 'tun-west');
});

test('拒绝原因覆盖：未登记名称、应用越权、未知应用', () => {
  assert.equal(
    decideLookup(lab, ctxWifi, 'guide', 'evil.example.net').reason,
    'name-unregistered',
  );
  assert.equal(
    decideLookup(lab, ctxWifi, 'guide', 'status.ops.guide.example').reason,
    'app-scope-denied',
  );
  assert.equal(
    decideLookup(lab, ctxWifi, 'ghost', 'show.guide.example').reason,
    'app-unknown',
  );
});

test('别名跨场馆时按目标命名空间重新授权', () => {
  // duty 没有 west 授权，不能跟随 east 内指向 west 的别名。
  const denied = decideFollow(lab, ctxWifi, 'duty', 'svc.edge.guide.example');
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'app-scope-denied');
  // regional 同时有 east/west 授权，可以继续。
  const allowed = decideFollow(lab, ctxWifi, 'regional', 'svc.edge.guide.example');
  assert.equal(allowed.ok, true);
  assert.equal(allowed.resolver, 'west-dns');
});

test('网络可用性判断区分物理网络与隧道', () => {
  assert.equal(networkActive('wifi', ctxWifi), true);
  assert.equal(networkActive('cell', ctxWifi), false);
  assert.equal(networkActive('tun-east', ctxWifi), true);
  assert.equal(networkActive('tun-east', ctxCell), false);
  assert.equal(networkActive('tun-west', ctxCell), true);
});

test('别名链任一段过期即整条失效', () => {
  const segments = [
    { expiresAt: 100, sourceScope: 'east' },
    { expiresAt: 90, sourceScope: 'west' },
  ];
  assert.equal(chainLive(segments, 89), true);
  assert.equal(chainLive(segments, 90), false);
});

test('转发决策：公开来源的地址不能用于内部分类名字', () => {
  const spoofed = {
    name: 'ticket.ops.guide.example',
    segments: [{
      expiresAt: 9999, sourceScope: 'public', value: '192.0.2.32',
    }],
  };
  const decision = decideForward(lab, ctxWifi, 'duty', spoofed, 10);
  assert.equal(decision.ok, false);
  assert.equal(decision.reason, 'provenance-scope-mismatch');
});

test('转发决策：cell 下公开名字无公开转发方时暂缓', () => {
  const publicResolution = {
    name: 'show.guide.example',
    segments: [{
      expiresAt: 9999, sourceScope: 'public',
      sourceNetwork: 'wifi', value: '192.0.2.32',
    }],
  };
  // cell 下 wifi 不是活动网络，先被网络可用性挡下。
  assert.equal(
    decideForward(lab, ctxCell, 'guide', publicResolution, 10).reason,
    'tunnel-unavailable',
  );
  const onWifi = decideForward(lab, ctxWifi, 'guide', publicResolution, 10);
  assert.equal(onWifi.ok, true);
  assert.equal(onWifi.forwarder, 'public-forward');
});

test('转发决策：TTL 到期与隧道缺失都会被挡下', () => {
  const internal = {
    name: 'ticket.ops.guide.example',
    segments: [{
      expiresAt: 50, sourceScope: 'east',
      sourceNetwork: 'tun-east', value: '192.0.2.32',
    }],
  };
  assert.equal(decideForward(lab, ctxWifi, 'duty', internal, 50).reason, 'ttl-expired');
  assert.equal(
    decideForward(lab, ctxCell, 'duty', internal, 40).reason,
    'tunnel-unavailable',
  );
});

test('转发决策：物理网络未登记转发方时给出 public-network-unserved', () => {
  // 构造一个“wifi 活动但没有 wifi 转发方”的最小登记，覆盖暂缓原因分支。
  const miniLab = {
    ...lab,
    actors: Object.fromEntries(
      Object.entries(lab.actors).filter(([id]) => id !== 'public-forward'),
    ),
  };
  const publicResolution = {
    name: 'show.guide.example',
    segments: [{
      expiresAt: 9999, sourceScope: 'public',
      sourceNetwork: 'wifi', value: '192.0.2.32',
    }],
  };
  assert.equal(
    decideForward(miniLab, ctxWifi, 'guide', publicResolution, 10).reason,
    'public-network-unserved',
  );
});
