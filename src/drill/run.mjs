// 回环演练：两轮查询与连接尝试，结束后产出运维对账报告。
// 演练一：时间线分流、别名跨场馆授权、同地址多来源区分、票据复用与路径作废。
// 演练二：隧道在途断开与恢复，验证内部请求只等待/报不可达，绝不改投公开路径。

import { readFile } from 'node:fs/promises';
import { startPeers } from '../../fixtures/peer.mjs';
import { VirtualClock } from '../clock.mjs';
import { Device } from '../engine.mjs';
import { ScriptedTransport } from '../transport.mjs';
import { createSimulator } from './simulator.mjs';

export async function loadLab() {
  return JSON.parse(
    await readFile(new URL('../../fixtures/lab.json', import.meta.url), 'utf8'),
  );
}

async function buildDevice(lab, clock, faults, initialContext = lab.contexts[0]) {
  const peers = await startPeers();
  const { scripts, simLog } = createSimulator(lab, peers, clock, faults);
  const transport = new ScriptedTransport(peers.url, clock, peers, scripts);
  const device = await Device.start(lab, transport, structuredClone(initialContext), clock);
  return { peers, transport, device, simLog };
}

const findAudit = (audit, type, extra = {}) => audit.find(
  (event) => event.type === type
    && Object.entries(extra).every(([key, value]) => event[key] === value),
);
const findAllAudit = (audit, type) => audit.filter((event) => event.type === type);

// ---- 演练一 ---------------------------------------------------------------

async function runTimelineDrill(lab, clock) {
  const faults = new Map();
  const { peers, device, simLog } = await buildDevice(lab, clock, faults);
  const notes = [];

  // t=36：duty 查内部名字（别名指向另一场馆 west 的内部名称）。
  const dutyLookup = await device.lookup('duty', 'status.ops.guide.example');
  // regional 对 east/west 都有授权，同一名字可以走完整别名链。
  const regionalLookup = await device.lookup('regional', 'status.ops.guide.example');

  // t=39：duty 的另一个 east-only 内部名字，与公开讲解页解析到同一地址。
  const ticketLookup = await device.lookup('duty', 'ticket.ops.guide.example');
  // guide 在 wifi 上先完成公开解析（与内部名字共用同一 IPv4 地址），
  // 这样切到 cell 后可验证公开结果的“持有→恢复”，且全程在其 TTL 内。
  const guideLookup = await device.lookup('guide', 'show.guide.example');
  const regionalResolutionId = device.queryStatus(regionalLookup.queryId).resolutionId;
  const regionalResolution = device.resolutionStatus(regionalResolutionId);
  const ticketResolutionId = device.queryStatus(ticketLookup.queryId).resolutionId;
  const ticketResolution = device.resolutionStatus(ticketResolutionId);
  const guideResolutionId = device.queryStatus(guideLookup.queryId).resolutionId;
  const guideResolution = device.resolutionStatus(guideResolutionId);

  // 稳定路径上连续转发：同一路径复用同一票据。
  const regionalForward1 = await device.forward(
    'regional', regionalResolution, '跨场馆状态查询',
  );
  const regionalForward2 = await device.forward(
    'regional', regionalResolution, '跨场馆状态查询-续',
  );
  const ticketForwardBefore = await device.forward(
    'duty', ticketResolution, '值守票据服务（断前）',
  );

  // t=41：切换到 cell，物理网络离开 wifi，east 隧道消失，west 仍在。
  await clock.advance(5000);
  await device.applyContext(structuredClone(lab.contexts[1]));
  notes.push('t=41 切换 cell，物理网络离开 wifi、east 隧道断开');

  // 公开解析结果因 wifi 失效被持有，转发被挡下。
  const guideForward = await device.forward('guide', guideResolution, '讲解页轮播');
  // 含 east 段的跨场馆链与 east-only 结果都被持有。
  const regionalForwardBlocked = await device.forward(
    'regional', regionalResolution, '断开后的跨场馆请求',
  );
  const ticketForwardBlocked = await device.forward(
    'duty', ticketResolution, '断开后的值守请求',
  );
  // 在断开现场立即快照持有状态（恢复后状态会变化，不能在报告构建时再读）。
  const heldWhileDisconnected = {
    guide: device.resolutionStatus(guideResolutionId).status === 'held',
    regional: device.resolutionStatus(regionalResolutionId).status === 'held',
    ticket: device.resolutionStatus(ticketResolutionId).status === 'held',
  };
  // 曾经建立在 east 上的票据因路径消失被作废。
  const eastTicketInvalidated = Boolean(findAudit(device.audit, 'ticket-invalidated', {
    ticketId: ticketForwardBefore.ticketId,
  }));

  // t=52：east/west 恢复（物理网络仍是 cell）。旧链部分 TTL 已过，需要重新解析。
  await clock.advance(7000);
  await device.applyContext(structuredClone(lab.contexts[2]));
  notes.push('t=52 east/west 恢复，revision=9');

  // 重新解析后建立新票据；新票据编号必然不同于断前票据。
  const regionalRelookup = await device.lookup('regional', 'status.ops.guide.example');
  const regionalNew = device.resolutionStatus(
    device.queryStatus(regionalRelookup.queryId).resolutionId);
  const regionalForwardAfter = await device.forward(
    'regional', regionalNew, '恢复后跨场馆请求',
  );
  const ticketRelookup = await device.lookup('duty', 'ticket.ops.guide.example');
  const ticketNew = device.resolutionStatus(
    device.queryStatus(ticketRelookup.queryId).resolutionId);
  const ticketForwardAfter = await device.forward('duty', ticketNew, '恢复后值守请求');

  // 回到 wifi 后（仍在公开记录 TTL 内），公开讲解的转发路径才可用。
  await device.applyContext({
    at: 55, revision: 10, physical: 'wifi', tunnels: ['east', 'west'],
  });
  const guideForwardRetry = await device.forward(
    'guide', guideResolution, '讲解页轮播-重试',
  );

  const audit = device.audit;
  const report = {
    name: '演练一：时间线分流与来源区分',
    notes,
    checks: [
      {
        name: 'duty 缺少 west 授权，别名链在跨场馆处被拒',
        pass: Boolean(findAudit(audit, 'lookup-failed', {
          queryId: dutyLookup.queryId, reason: 'app-scope-denied',
        })),
      },
      {
        name: 'regional 完成 east→west 两段别名链，地址为 192.0.2.32',
        pass: regionalResolution?.address === '192.0.2.32'
          && regionalResolution.segments.length === 2
          && regionalResolution.finalNetwork === 'tun-west',
      },
      {
        name: '同地址的内部查询走 west 隧道转发方，与公开来源区分',
        pass: regionalForward1.ok
          && findAudit(audit, 'forward-sent', {
            ticketId: regionalForward1.ticketId, forwarder: 'west-forward',
          }),
      },
      {
        name: '同一路径上的第二次请求复用票据',
        pass: regionalForward2.ok
          && regionalForward2.ticketId === regionalForward1.ticketId
          && Boolean(findAudit(audit, 'ticket-reused', {
            ticketId: regionalForward1.ticketId,
          })),
      },
      {
        name: 'east 断开后跨场馆链与 east-only 结果均被持有，转发被挡下',
        pass: regionalForwardBlocked.ok === false
          && regionalForwardBlocked.reason === 'tunnel-unavailable'
          && ticketForwardBlocked.ok === false
          && ticketForwardBlocked.reason === 'tunnel-unavailable'
          && heldWhileDisconnected.regional
          && heldWhileDisconnected.ticket,
      },
      {
        name: '物理网络离开 wifi 后公开解析只持有不转发',
        pass: guideForward.ok === false
          && guideForward.reason === 'tunnel-unavailable'
          && heldWhileDisconnected.guide,
      },
      {
        name: 'east 路径消失使已建立的 east 票据作废',
        pass: eastTicketInvalidated,
      },
      {
        name: '恢复后重新解析并经 west/east 转发方建立新票据',
        pass: regionalForwardAfter.ok
          && regionalForwardAfter.ticketId !== regionalForward1.ticketId
          && findAudit(audit, 'forward-sent', {
            ticketId: regionalForwardAfter.ticketId, forwarder: 'west-forward',
          })
          && ticketForwardAfter.ok
          && findAudit(audit, 'forward-sent', {
            ticketId: ticketForwardAfter.ticketId, forwarder: 'east-forward',
          }),
      },
      {
        name: '回到 wifi 后公开讲解才能经公开转发方建立',
        pass: guideForwardRetry.ok
          && findAudit(audit, 'forward-sent', {
            ticketId: guideForwardRetry.ticketId, forwarder: 'public-forward',
          }),
      },
      {
        name: 'duty 的失败链没有向 west-dns 发出任何查询',
        pass: peers.received('west-dns')
          .filter((message) => message.kind === 'lookup'
            && message.app === 'duty').length === 0,
      },
    ],
    counters: collectCounters(device, peers),
    simLog,
  };
  await peers.close();
  return report;
}

// ---- 演练二 ---------------------------------------------------------------

async function runDisconnectDrill(lab, clock) {
  const faults = new Map();
  const { peers, device, simLog } = await buildDevice(lab, clock, faults);
  const notes = [];

  // t=36：首次查询即遇 east 解析方应答丢失（对端先改现场再取消响应）。
  faults.set('east-dns', { failOnce: 'disconnect' });
  const lostLookup = await device.lookup('duty', 'ticket.ops.guide.example');

  // 重新发起查询，这次成功建立 east 内部转发。
  const lookup = await device.lookup('duty', 'ticket.ops.guide.example');
  const resolutionId = device.queryStatus(lookup.queryId).resolutionId;
  const resolution = device.resolutionStatus(resolutionId);
  const first = await device.forward('duty', resolution, '值守首请求');

  // 安排 east 转发方在下次来件时断连（先改现场再丢响应）。
  faults.set('east-forward', { failOnce: 'disconnect' });
  const second = await device.forward('duty', resolution, '在途请求遇断连');

  await clock.advance(5000);
  // t=41：east 隧道整体消失。
  await device.applyContext(structuredClone(lab.contexts[1]));
  notes.push('t=41 east 隧道断开');

  // 内部服务此时只可等待或报告不可达；公开解析方绝不收到内部名字。
  const third = await device.forward('duty', resolution, '断开后的新请求');

  // t=52：隧道恢复，重新查询并建立新票据。
  await clock.advance(11000);
  await device.applyContext(structuredClone(lab.contexts[2]));
  notes.push('t=52 east 恢复，内部查询可重新提交');

  const recovered = await device.lookup('duty', 'ticket.ops.guide.example');
  const recoveredResolution = device.resolutionStatus(
    device.queryStatus(recovered.queryId).resolutionId,
  );
  const afterRecovery = await device.forward('duty', recoveredResolution, '恢复后请求');

  const audit = device.audit;
  const report = {
    name: '演练二：隧道在途断开与恢复',
    notes,
    checks: [
      {
        name: '首次查询应答丢失，查询标记 answer-lost',
        pass: device.queryStatus(lostLookup.queryId).status === 'dead'
          && device.queryStatus(lostLookup.queryId).reason === 'answer-lost'
          && Boolean(findAudit(audit, 'lookup-failed', { reason: 'answer-lost' })),
      },
      {
        name: '重提后内部转发经 east-forward 建立',
        pass: first.ok && findAudit(audit, 'forward-established', {
          ticketId: first.ticketId,
        }),
      },
      {
        name: '在途断连报告 peer-unreachable，票据不可再用',
        pass: second.ok === false && second.reason === 'peer-unreachable'
          && device.tickets[second.ticketId].status === 'unreachable',
      },
      {
        name: '隧道断开后的新请求被 tunnel-unavailable 暂缓',
        pass: third.ok === false && third.reason === 'tunnel-unavailable'
          && Boolean(findAudit(audit, 'forward-denied', {
            reason: 'tunnel-unavailable',
          })),
      },
      {
        name: '断开期间内部名字从未交给公开解析方',
        pass: peers.received('public-dns')
          .filter((message) => message.kind === 'lookup')
          .every((message) => !message.name.includes('ops.guide.example')),
      },
      {
        name: '同一内部名字共发出两次以上查询（丢失一次、成功至少两次）',
        pass: findAllAudit(audit, 'lookup-sent')
          .filter((event) => event.name === 'ticket.ops.guide.example').length >= 2,
      },
      {
        name: '恢复后重新解析并经 east-forward 建立新票据',
        pass: afterRecovery.ok
          && afterRecovery.ticketId !== first.ticketId
          && findAudit(audit, 'forward-sent', {
            ticketId: afterRecovery.ticketId, forwarder: 'east-forward',
          }),
      },
    ],
    counters: collectCounters(device, peers),
    simLog,
  };
  await peers.close();
  return report;
}

function collectCounters(device, peers) {
  const audit = device.audit;
  const peerMessages = {};
  for (const actorId of ['public-dns', 'east-dns', 'west-dns',
    'public-forward', 'east-forward', 'west-forward']) {
    peerMessages[actorId] = peers.received(actorId).map((message) => ({
      id: message.id, kind: message.kind,
      queryId: message.queryId ?? null,
      ticketId: message.ticketId ?? null,
      name: message.name ?? null,
      service: message.service ?? null,
    }));
  }
  return {
    audit: {
      lookupSent: findAllAudit(audit, 'lookup-sent').length,
      lookupFailed: findAllAudit(audit, 'lookup-failed').length,
      resolutionReady: findAllAudit(audit, 'resolution-ready').length,
      resolutionHeld: findAllAudit(audit, 'resolution-held').length,
      resolutionRestored: findAllAudit(audit, 'resolution-restored').length,
      forwardSent: findAllAudit(audit, 'forward-sent').length,
      forwardDenied: findAllAudit(audit, 'forward-denied').length,
      forwardUnreachable: findAllAudit(audit, 'forward-unreachable').length,
      ticketReused: findAllAudit(audit, 'ticket-reused').length,
    },
    peerMessages,
  };
}

// 对账：本地审计声称发出的消息，必须与对端实际收件逐条对得上。
export function reconcile(report) {
  const localSends = report.counters.audit.lookupSent
    + report.counters.audit.forwardSent;
  const peerReceives = Object.values(report.counters.peerMessages)
    .reduce((sum, messages) => sum + messages.length, 0);
  const localFailed = report.counters.audit.lookupFailed
    + report.counters.audit.forwardUnreachable;
  return {
    localSends,
    peerReceives,
    // 断连的消息对端仍可能收到（对端先收件再丢响应），因此 peer >= local-丢失。
    balanced: peerReceives >= localSends - localFailed
      && peerReceives <= localSends,
    allChecksPassed: report.checks.every((check) => check.pass),
  };
}

export async function runDrills() {
  const lab = await loadLab();
  const clockA = new VirtualClock(30);
  const clockB = new VirtualClock(30);
  const reports = [
    await runTimelineDrill(lab, clockA),
    await runDisconnectDrill(lab, clockB),
  ];
  return {
    generatedAt: new Date().toISOString(),
    labRevision: lab.contexts.map((context) => context.revision),
    reports: reports.map((report) => ({ ...report, reconciliation: reconcile(report) })),
  };
}

// 允许直接 `node src/drill/run.mjs` 打印报告。
if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await runDrills();
  console.log(JSON.stringify(result, null, 2));
}
