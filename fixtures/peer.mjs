import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

const lab = JSON.parse(await readFile(new URL('./lab.json', import.meta.url), 'utf8'));

export async function startPeers(initial = lab.actors) {
  const actors = new Map();
  for (const [id, state] of Object.entries(initial)) {
    actors.set(id, {
      generation: 1,
      state: structuredClone(state),
      online: true,
      replies: [],
      messages: [],
    });
  }

  const actor = (id) => {
    if (!actors.has(id)) throw new RangeError('没有这个对端');
    return actors.get(id);
  };

  const serve = async (request, response) => {
    const match = /^\/actors\/([a-z0-9-]+)(\/messages)?$/.exec(request.url);
    if (!match || !actors.has(match[1])) {
      response.writeHead(404).end();
      return;
    }
    const [, id, messagesPath] = match;
    const current = actor(id);

    const send = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };

    if (!current.online) {
      send(503, { actor: id, status: 'unreachable' });
      return;
    }
    if (request.method === 'GET' && !messagesPath) {
      send(200, { actor: id, generation: current.generation, state: current.state });
      return;
    }
    if (request.method !== 'POST' || !messagesPath) {
      response.writeHead(405).end();
      return;
    }

    let bytes = 0;
    const chunks = [];
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    let message;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      send(400, { actor: id, status: 'invalid-json' });
      return;
    }
    if (!message || typeof message.id !== 'string' || typeof message.kind !== 'string') {
      send(400, { actor: id, status: 'missing-message-fields' });
      return;
    }
    if (message.ifGeneration !== undefined && message.ifGeneration !== current.generation) {
      send(409, { actor: id, generation: current.generation, status: 'stale-read' });
      return;
    }

    current.messages.push(structuredClone(message));
    const planned = current.replies.shift() ?? {};
    if (planned.state !== undefined) {
      current.generation += 1;
      current.state = structuredClone(planned.state);
    }
    if (planned.disconnect) {
      response.destroy();
      return;
    }
    send(planned.status ?? 202, planned.body ?? {
      actor: id, id: message.id, generation: current.generation, status: 'received',
    });
  };

  const server = createServer((request, response) => {
    serve(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    publish(id, value) {
      const current = actor(id);
      current.generation += 1;
      current.state = structuredClone(value);
    },
    setOnline(id, online) {
      actor(id).online = online;
    },
    nextReply(id, reply) {
      actor(id).replies.push(structuredClone(reply));
    },
    // 取出并清空尚未被消费的预排应答。用于调用方在 409（对端未收件）
    // 之后丢弃本次预排，避免滞留应答污染后续请求。
    drainReplies(id) {
      const current = actor(id);
      const queued = structuredClone(current.replies);
      current.replies = [];
      return queued;
    },
    received(id) {
      return structuredClone(actor(id).messages);
    },
    close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      return closed;
    },
  };
}
