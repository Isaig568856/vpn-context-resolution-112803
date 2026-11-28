// 在通用回环对端之上编排模拟解析方与转发方的现场行为。
// 引擎真正发起 HTTP 请求；本模块只在“请求到达前”安排对端如何应答，
// 因此解析迟到、断连、代际变化都经过真实的回环链路。

import { normalizeName } from '../policy.mjs';

const DNS_ACTORS = ['public-dns', 'east-dns', 'west-dns'];

function indexRecords(lab) {
  const byName = new Map();
  for (const record of lab.records) {
    const key = normalizeName(record.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(record);
  }
  return byName;
}

// faults: Map<actorId, { failOnce?: 'disconnect' | 'offline' }>
export function createSimulator(lab, peers, clock, faults = new Map()) {
  const byName = indexRecords(lab);
  const simLog = [];
  const scripts = new Map();

  const consumeFault = (actorId) => {
    const fault = faults.get(actorId);
    if (!fault) return null;
    faults.delete(actorId);
    return fault;
  };

  for (const actorId of DNS_ACTORS) {
    scripts.set(actorId, {
      latencyMs: 0,
      beforeDeliver(control, message) {
        if (message.kind !== 'lookup') return;
        const fault = consumeFault(actorId);
        const records = byName.get(normalizeName(message.name)) ?? [];
        const record = records.find((candidate) => candidate.actor === actorId)
          ?? records[0]
          ?? null;
        simLog.push({
          at: clock.now(), actor: actorId, kind: 'lookup-received',
          queryId: message.queryId, name: message.name, hop: message.hop,
        });
        if (fault?.failOnce === 'disconnect') {
          // 先更新现场状态（代际+1），再取消 HTTP 响应，模拟应答丢失。
          control.nextReply(actorId, {
            disconnect: true,
            state: { context: lab.actors[actorId].context, degraded: true },
          });
          simLog.push({
            at: clock.now(), actor: actorId, kind: 'answer-lost',
            queryId: message.queryId,
          });
          return;
        }
        if (fault?.failOnce === 'offline') {
          control.nextReply(actorId, {});
          control.setOnline(actorId, false);
          simLog.push({
            at: clock.now(), actor: actorId, kind: 'went-offline',
            queryId: message.queryId,
          });
          return;
        }
        if (!record) {
          control.nextReply(actorId, {
            status: 422,
            body: { actor: actorId, status: 'no-record', id: message.id },
          });
          return;
        }
        control.nextReply(actorId, {
          status: 202,
          body: {
            actor: actorId,
            id: message.id,
            kind: 'lookup-result',
            queryId: message.queryId,
            at: clock.now(),
            record: {
              name: record.name,
              kind: record.kind,
              value: record.value,
              ttl: record.ttl,
            },
          },
        });
      },
    });
  }

  for (const [actorId, state] of Object.entries(lab.actors)) {
    if (typeof state.network !== 'string') continue;
    scripts.set(actorId, {
      latencyMs: 0,
      beforeDeliver(control, message) {
        if (message.kind !== 'forward') return;
        const fault = consumeFault(actorId);
        simLog.push({
          at: clock.now(), actor: actorId, kind: 'forward-received',
          ticketId: message.ticketId, service: message.service,
          address: message.address, network: message.network,
          resolutionId: message.resolutionId, app: message.app,
        });
        if (fault?.failOnce === 'disconnect') {
          control.nextReply(actorId, {
            disconnect: true,
            state: { network: state.network, degraded: true },
          });
          simLog.push({
            at: clock.now(), actor: actorId, kind: 'forward-connection-lost',
            ticketId: message.ticketId,
          });
        }
      },
    });
  }

  return { scripts, simLog };
}
