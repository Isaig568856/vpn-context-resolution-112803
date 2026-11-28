// 设备端决策核心。
// 负责：查询授权与解析方选择、别名链逐跳授权、迟到应答隔离、
// 网络/隧道变化后的重确认、转发路径选择、票据复用与审计。
// 所有现场 IO 都经过注入的 transport，引擎本身不直接操作 HTTP。

import {
  decideFollow,
  decideForward,
  decideLookup,
  normalizeName,
} from './policy.mjs';
import { UnreachableError } from './transport.mjs';
import { WallClock } from './clock.mjs';

export class Device {
  #lab;
  #transport;
  #clock;
  #context;
  #generations = new Map();
  #queries = new Map();
  #resolutions = new Map();
  #tickets = new Map();
  #audit = [];
  #seq = 0;
  #heldSubmissions = new Set();

  constructor(lab, transport, context, clock = new WallClock()) {
    this.#lab = lab;
    this.#transport = transport;
    this.#clock = clock;
    this.#context = context;
  }

  static async start(lab, transport, context, clock = new WallClock()) {
    const device = new Device(lab, transport, context, clock);
    await device.#seedGenerations();
    return device;
  }

  #id(prefix) {
    this.#seq += 1;
    return `${prefix}-${this.#seq}`;
  }

  #record(type, fields) {
    this.#audit.push({
      at: this.#clock.now(),
      revision: this.#context.revision,
      type,
      ...fields,
    });
  }

  get context() {
    return structuredClone(this.#context);
  }

  get audit() {
    return structuredClone(this.#audit);
  }

  get queries() {
    return structuredClone(this.#queries);
  }

  get resolutions() {
    return structuredClone(this.#resolutions);
  }

  get tickets() {
    return Object.fromEntries(
      [...this.#tickets].map(([id, ticket]) => [id, structuredClone(ticket)]),
    );
  }

  async #seedGenerations() {
    await Promise.all(
      Object.keys(this.#lab.actors).map((actorId) => this.#refreshGeneration(actorId)),
    );
  }

  async #refreshGeneration(actorId) {
    try {
      const info = await this.#transport.getActor(actorId);
      this.#generations.set(actorId, info.generation);
    } catch (error) {
      if (!(error instanceof UnreachableError)) throw error;
      // 对端暂不可达时不缓存代际，发送时再尝试读取。
      this.#generations.delete(actorId);
    }
  }

  // 带代际的发送：409 表示本地依据的代际已过期，刷新后至多重试一次。
  // 409 时对端并未收件，重试不会产生重复消息。
  async #postWithGeneration(actorId, message) {
    const send = async () => {
      if (!this.#generations.has(actorId)) await this.#refreshGeneration(actorId);
      const generation = this.#generations.get(actorId);
      const envelope = generation === undefined
        ? message
        : { ...message, ifGeneration: generation };
      const reply = await this.#transport.postMessage(actorId, envelope);
      if (reply.status === 409) {
        await this.#refreshGeneration(actorId);
        return { status: 409, body: reply.body };
      }
      if (reply.body?.generation !== undefined) {
        this.#generations.set(actorId, reply.body.generation);
      }
      return reply;
    };
    const first = await send();
    if (first.status !== 409) return first;
    return send();
  }

  // ---- 查询 ----------------------------------------------------------------

  // 应用提出查询。返回查询编号；完成/拒绝结果通过审计与查询状态观察。
  async lookup(appId, rawName) {
    let name;
    try {
      name = normalizeName(rawName);
    } catch (error) {
      this.#record('lookup-denied', { app: appId, name: rawName, reason: 'name-invalid' });
      return { ok: false, reason: 'name-invalid' };
    }
    const decision = decideLookup(this.#lab, this.#context, appId, name);
    if (!decision.ok) {
      this.#record('lookup-denied', {
        app: appId, name, reason: decision.reason,
        scope: decision.scope ?? null, network: decision.network ?? null,
      });
      return { ok: false, reason: decision.reason, name };
    }

    const queryId = this.#id('q');
    const query = {
      id: queryId,
      app: appId,
      name,
      scope: decision.scope,
      resolver: decision.resolver,
      network: decision.network,
      status: 'submitting',
      hop: 0,
      parentQueryId: null,
      revisionAtSubmit: this.#context.revision,
      resolutionId: null,
      reason: null,
    };
    this.#queries.set(queryId, query);
    this.#record('lookup-decided', {
      queryId, app: appId, name, scope: decision.scope,
      resolver: decision.resolver, network: decision.network,
    });
    await this.#submitLookup(query);
    return { ok: true, queryId };
  }

  async #submitLookup(query) {
    if (query.resolutionId || query.status === 'dead') return;
    const decision = decideLookup(this.#lab, this.#context, query.app, query.name);
    if (!decision.ok) {
      // 提交前或重提时路径已不可用：内部请求只能等待，绝不改投公开解析方。
      query.status = 'held';
      query.reason = decision.reason;
      this.#heldSubmissions.add(query.id);
      this.#record('lookup-deferred', {
        queryId: query.id, app: query.app, name: query.name,
        reason: decision.reason, network: decision.network ?? null,
      });
      return;
    }
    query.status = 'submitting';
    query.resolver = decision.resolver;
    query.network = decision.network;
    query.revisionAtSubmit = this.#context.revision;
    this.#heldSubmissions.delete(query.id);

    const messageId = this.#id('m');
    const message = {
      id: messageId,
      kind: 'lookup',
      queryId: query.id,
      app: query.app,
      name: query.name,
      hop: query.hop,
    };
    this.#record('lookup-sent', {
      queryId: query.id, messageId, resolver: decision.resolver,
      name: query.name, hop: query.hop,
    });

    let reply;
    try {
      reply = await this.#postWithGeneration(decision.resolver, message);
    } catch (error) {
      if (error instanceof UnreachableError) {
        this.#killQuery(query, 'answer-lost', decision.resolver);
        return;
      }
      throw error;
    }

    // 关键判定：应答迟到时，先确认它依据的解析方/网络在当前上下文是否仍有效。
    const late = this.#context.revision !== query.revisionAtSubmit;
    const current = decideLookup(this.#lab, this.#context, query.app, query.name);
    if (!current.ok) {
      this.#killQuery(query, current.reason, decision.resolver, { late: true });
      return;
    }
    if (current.resolver !== query.resolver || current.network !== query.network) {
      // 迟到结果属于旧网络/旧解析方，不能交给新网络使用。
      this.#killQuery(query, 'late-answer-context-changed', decision.resolver, {
        late: true, expectedResolver: current.resolver, expectedNetwork: current.network,
      });
      return;
    }
    if (late) {
      this.#record('late-answer-revalidated', {
        queryId: query.id, resolver: decision.resolver,
        fromRevision: query.revisionAtSubmit, revision: this.#context.revision,
      });
    }
    await this.#processAnswer(query, reply, decision.resolver);
  }

  #killQuery(query, reason, actor, extra = {}) {
    query.status = 'dead';
    query.reason = reason;
    this.#heldSubmissions.delete(query.id);
    this.#record('lookup-failed', {
      queryId: query.id, app: query.app, name: query.name,
      resolver: actor, reason, ...extra,
    });
  }

  async #processAnswer(query, reply, resolverActor) {
    const answer = reply.body;
    if (reply.status !== 202 || !answer || answer.kind !== 'lookup-result') {
      this.#killQuery(query, 'malformed-answer', resolverActor);
      return;
    }
    const { record } = answer;
    if (!record || typeof record.name !== 'string'
      || (record.kind !== 'A' && record.kind !== 'CNAME')
      || typeof record.value !== 'string' || !Number.isFinite(record.ttl)) {
      this.#killQuery(query, 'malformed-answer', resolverActor);
      return;
    }
    const answerAt = Number.isFinite(answer.at) ? answer.at : this.#clock.now();
    const segment = {
      recordName: normalizeName(record.name),
      kind: record.kind,
      value: record.kind === 'CNAME' ? normalizeName(record.value) : record.value,
      ttl: record.ttl,
      answerAt,
      expiresAt: answerAt + record.ttl,
      sourceResolver: resolverActor,
      sourceScope: query.scope,
      sourceNetwork: query.network,
    };
    query.segments = [...(query.segments ?? []), segment];

    if (record.kind === 'CNAME') {
      await this.#followCname(query, segment);
      return;
    }
    this.#completeResolution(query);
  }

  async #followCname(parent, segment) {
    // 别名指向另一场馆的内部名称时，重新对目标命名空间做授权与路径判断。
    const follow = decideFollow(this.#lab, this.#context, parent.app, segment.value);
    if (!follow.ok) {
      this.#killQuery(parent, follow.reason, parent.resolver, {
        cnameTarget: segment.value, hop: parent.hop + 1,
      });
      return;
    }
    const childId = this.#id('q');
    const child = {
      id: childId,
      app: parent.app,
      name: follow.name,
      scope: follow.scope,
      resolver: follow.resolver,
      network: follow.network,
      status: 'submitting',
      hop: parent.hop + 1,
      parentQueryId: parent.id,
      revisionAtSubmit: this.#context.revision,
      resolutionId: null,
      reason: null,
    };
    this.#queries.set(childId, child);
    this.#record('cname-follow', {
      parentQueryId: parent.id, queryId: childId, app: parent.app,
      from: parent.name, to: follow.name, scope: follow.scope,
      resolver: follow.resolver, network: follow.network, hop: child.hop,
    });
    await this.#submitLookup(child);
  }

  #lineageOf(query) {
    const chain = [];
    let current = query;
    while (current) {
      chain.unshift(current);
      current = current.parentQueryId ? this.#queries.get(current.parentQueryId) : null;
    }
    return chain;
  }

  #completeResolution(terminal) {
    const lineage = this.#lineageOf(terminal);
    const root = lineage[0];
    if (root.resolutionId) return; // 重复迟到应答，忽略。
    const segments = lineage.flatMap((query) => query.segments ?? []);
    const finalSegment = segments[segments.length - 1];
    const resolutionId = this.#id('r');
    const resolution = {
      id: resolutionId,
      app: root.app,
      name: root.name,
      scope: root.scope,
      segments,
      address: finalSegment.value,
      finalNetwork: finalSegment.sourceNetwork,
      finalScope: finalSegment.sourceScope,
      status: 'active',
      reason: null,
      queryIds: lineage.map((query) => query.id),
      bornRevision: this.#context.revision,
    };
    this.#resolutions.set(resolutionId, resolution);
    for (const query of lineage) {
      query.status = 'resolved';
      query.resolutionId = resolutionId;
      this.#heldSubmissions.delete(query.id);
    }
    this.#record('resolution-ready', {
      resolutionId, queryId: root.id, app: root.app, name: root.name,
      scope: root.scope, hops: lineage.length, address: resolution.address,
      finalNetwork: resolution.finalNetwork,
      segmentCount: segments.length,
      earliestExpiry: Math.min(...segments.map((segment) => segment.expiresAt)),
    });
  }

  // ---- 网络/隧道变化 --------------------------------------------------------

  // 现场上报新的物理网络与有效隧道（带整体修订号）。
  async applyContext(context) {
    const previous = this.#context;
    this.#context = context;
    this.#record('context-changed', {
      fromRevision: previous.revision, revision: context.revision,
      physical: context.physical, tunnels: [...context.tunnels],
    });
    this.#reconfirmResolutions();
    this.#invalidateTickets();
    await this.#flushHeldSubmissions();
  }

  #invalidateTickets() {
    for (const ticket of this.#tickets.values()) {
      if (ticket.status !== 'established') continue;
      if (!this.#networkActive(ticket.network)) {
        ticket.status = 'path-changed';
        this.#record('ticket-invalidated', {
          ticketId: ticket.id, resolutionId: ticket.resolutionId,
          network: ticket.network, reason: 'network-left-context',
        });
      }
    }
  }

  #reconfirmResolutions() {
    const now = this.#clock.now();
    for (const resolution of this.#resolutions.values()) {
      const expired = now >= Math.min(
        ...resolution.segments.map((segment) => segment.expiresAt),
      );
      const missingNetwork = resolution.segments.some(
        (segment) => !this.#networkActive(segment.sourceNetwork),
      );
      if (expired || missingNetwork) {
        if (resolution.status !== 'held') {
          resolution.status = 'held';
          resolution.reason = expired ? 'ttl-expired' : 'tunnel-unavailable';
          this.#record('resolution-held', {
            resolutionId: resolution.id, name: resolution.name,
            reason: resolution.reason,
          });
        }
        continue;
      }
      if (resolution.status === 'held') {
        resolution.status = 'active';
        resolution.reason = null;
        this.#record('resolution-restored', {
          resolutionId: resolution.id, name: resolution.name,
        });
      }
    }
  }

  #networkActive(network) {
    if (network === this.#context.physical) return true;
    const tunnel = network.startsWith('tun-') ? network.slice(4) : null;
    return Boolean(tunnel && this.#context.tunnels.includes(tunnel));
  }

  async #flushHeldSubmissions() {
    const held = [...this.#heldSubmissions];
    const inFlight = [];
    for (const queryId of held) {
      const query = this.#queries.get(queryId);
      if (!query || query.status === 'dead' || query.resolutionId) {
        this.#heldSubmissions.delete(queryId);
        continue;
      }
      const decision = decideLookup(this.#lab, this.#context, query.app, query.name);
      if (decision.ok) {
        this.#record('held-submission-flush', {
          queryId, name: query.name, resolver: decision.resolver, network: decision.network,
        });
        this.#heldSubmissions.delete(queryId);
        inFlight.push(this.#submitLookup(query));
      }
    }
    // 等待重提完成，避免重提在上下文切换之后游离执行。
    await Promise.all(inFlight);
  }

  // ---- 转发 ----------------------------------------------------------------

  // 用一次已授权的解析结果建立真实的模拟转发。
  async forward(appId, resolution, serviceName) {
    const live = this.#resolutions.get(resolution?.id);
    if (!live) {
      return { ok: false, reason: 'resolution-unknown' };
    }
    const now = this.#clock.now();
    const decision = decideForward(this.#lab, this.#context, appId, live, now);
    if (!decision.ok) {
      this.#record('forward-denied', {
        resolutionId: live.id, app: appId, name: live.name,
        reason: decision.reason, network: decision.network ?? null,
      });
      if (decision.reason === 'tunnel-unavailable') {
        live.status = 'held';
        live.reason = 'tunnel-unavailable';
      }
      return { ok: false, reason: decision.reason, resolutionId: live.id };
    }

    // 路径身份只看承载网络（物理网络或具体隧道）。
    // 修订号本身不使票据失效；只有路径真的消失过（或在途时变化）才作废。
    const pathId = decision.network;
    let ticket = [...this.#tickets.values()].find(
      (candidate) => candidate.resolutionId === live.id
        && candidate.app === appId
        && candidate.pathId === pathId
        && candidate.status === 'established',
    );
    if (!ticket) {
      const ticketId = this.#id('t');
      ticket = {
        id: ticketId,
        resolutionId: live.id,
        app: appId,
        pathId,
        network: decision.network,
        forwarder: decision.forwarder,
        address: decision.address,
        status: 'opening',
        bornRevision: this.#context.revision,
      };
      this.#tickets.set(ticketId, ticket);
    } else {
      // 复用时把票据的代际依据刷新为当前现场，网络身份保持不变。
      ticket.bornRevision = this.#context.revision;
      this.#record('ticket-reused', {
        ticketId: ticket.id, resolutionId: live.id, pathId, serviceName,
      });
    }
    const wasEstablished = ticket.status === 'established';
    ticket.status = 'opening';

    const message = {
      id: this.#id('m'),
      kind: 'forward',
      ticketId: ticket.id,
      app: appId,
      service: serviceName,
      address: decision.address,
      network: decision.network,
      resolutionId: live.id,
      // 授权所依据的完整解析材料：每一跳的来源解析方、范围、网络与有效期。
      evidence: {
        name: live.name,
        scope: live.scope,
        segments: live.segments,
        queryIds: live.queryIds,
      },
    };
    this.#record('forward-sent', {
      ticketId: ticket.id, forwarder: decision.forwarder,
      resolutionId: live.id, app: appId, service: serviceName,
      address: decision.address, network: decision.network,
    });

    let reply;
    try {
      reply = await this.#postWithGeneration(decision.forwarder, message);
    } catch (error) {
      if (error instanceof UnreachableError) {
        ticket.status = 'unreachable';
        this.#record('forward-unreachable', {
          ticketId: ticket.id, forwarder: decision.forwarder,
          reason: 'peer-unreachable',
        });
        return { ok: false, reason: 'peer-unreachable', ticketId: ticket.id };
      }
      throw error;
    }

    // 转发在途期间现场发生过重评估：本次响应不再被接受（请求依据的是旧现场）。
    // 但票据是否作废只看承载网络：网络始终有效的，已建立的票据恢复为
    // established，仍可用于后续新请求；网络已经消失的，票据一并作废。
    if (this.#context.revision !== ticket.bornRevision
      || !this.#networkActive(decision.network)) {
      const networkGone = !this.#networkActive(decision.network);
      if (networkGone) {
        ticket.status = 'path-changed';
      } else if (wasEstablished) {
        ticket.status = 'established';
      }
      this.#record('forward-rejected-path-changed', {
        ticketId: ticket.id,
        fromRevision: ticket.bornRevision,
        revision: this.#context.revision,
        networkGone,
      });
      return {
        ok: false,
        reason: 'path-changed',
        ticketId: ticket.id,
        ticketStillValid: !networkGone && ticket.status === 'established',
      };
    }
    if (reply.status !== 202) {
      ticket.status = 'rejected';
      this.#record('forward-rejected', {
        ticketId: ticket.id, status: reply.status,
      });
      return { ok: false, reason: 'peer-rejected', ticketId: ticket.id };
    }
    ticket.status = 'established';
    this.#record('forward-established', {
      ticketId: ticket.id, forwarder: decision.forwarder,
      resolutionId: live.id, service: serviceName, pathId,
    });
    return { ok: true, ticketId: ticket.id, pathId, address: decision.address };
  }

  resolutionStatus(resolutionId) {
    const resolution = this.#resolutions.get(resolutionId);
    return resolution ? structuredClone(resolution) : null;
  }

  queryStatus(queryId) {
    const query = this.#queries.get(queryId);
    return query ? structuredClone(query) : null;
  }
}
