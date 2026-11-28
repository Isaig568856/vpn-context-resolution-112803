// 回环 HTTP 传输。所有对端都是 127.0.0.1 上的模拟服务，无需真实 VPN。
// ScriptedTransport 在真实 HTTP 之上叠加虚拟时钟延迟和“来件前现场编排”，
// 用来演练迟到应答、断连、代际变化等现场情况。

import { WallClock } from './clock.mjs';

export class UnreachableError extends Error {
  constructor(actorId, cause) {
    super(`对端不可达: ${actorId}`);
    this.name = 'UnreachableError';
    this.actorId = actorId;
    this.cause = cause;
  }
}

export class HttpTransport {
  constructor(baseUrl, clock = new WallClock()) {
    this.baseUrl = baseUrl;
    this.clock = clock;
  }

  async getActor(actorId) {
    let response;
    try {
      response = await fetch(`${this.baseUrl}/actors/${actorId}`);
    } catch (error) {
      throw new UnreachableError(actorId, error);
    }
    if (response.status === 503) throw new UnreachableError(actorId);
    if (!response.ok) {
      throw new Error(`读取对端 ${actorId} 失败: HTTP ${response.status}`);
    }
    return response.json();
  }

  // 不把 409/503 当作异常吞掉：调用方需要依据状态码区分“代际过期”和“不可达”。
  async postMessage(actorId, message) {
    let response;
    try {
      response = await fetch(`${this.baseUrl}/actors/${actorId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
      });
    } catch (error) {
      throw new UnreachableError(actorId, error);
    }
    if (response.status === 503) throw new UnreachableError(actorId);
    let body = null;
    const text = await response.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
    }
    return { status: response.status, body };
  }
}

export class ScriptedTransport extends HttpTransport {
  #control;
  #scripts;

  // control: startPeers() 返回的控制器，用来安排 nextReply/publish/setOnline。
  // scripts: Map<actorId, { latencyMs, beforeDeliver(peers, message, clock) }>
  constructor(baseUrl, clock, control, scripts = new Map()) {
    super(baseUrl, clock);
    this.#control = control;
    this.#scripts = scripts;
  }

  async postMessage(actorId, message) {
    const script = this.#scripts.get(actorId) ?? {};
    if (script.latencyMs) await this.clock.sleep(script.latencyMs);
    if (script.beforeDeliver) {
      script.beforeDeliver(this.#control, message, this.clock);
    }
    const reply = await super.postMessage(actorId, message);
    // 409 时对端在消息入队前就拒绝了，模拟器刚排队的应答不会被消费，
    // 会残留在对端队列里污染后续请求，这里排空该对端的滞留预排。
    if (reply.status === 409 && typeof this.#control.drainReplies === 'function') {
      this.#control.drainReplies(actorId);
    }
    return reply;
  }
}
