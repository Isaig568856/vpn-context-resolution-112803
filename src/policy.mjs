// 纯策略函数：命名空间登记、应用授权、解析方/转发方选择、结果校验。
// 不做任何网络 IO，便于单独测试。

// 名称比较大小写不敏感，末尾根点可省略，统一成小写且无根点的标签序列。
export function normalizeName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError('名称必须是非空字符串');
  }
  const trimmed = name.toLowerCase().replace(/\.$/, '');
  if (trimmed.length === 0 || trimmed.includes('..') || trimmed.startsWith('.')) {
    throw new TypeError(`非法名称: ${name}`);
  }
  return trimmed;
}

export function labelsOf(name) {
  return normalizeName(name).split('.');
}

// 按 DNS 标签做最具体后缀匹配：guide.example 不匹配 notguide.example。
function suffixMatches(name, suffix) {
  const nameLabels = labelsOf(name);
  const suffixLabels = labelsOf(suffix);
  if (suffixLabels.length > nameLabels.length) return false;
  const tail = nameLabels.slice(nameLabels.length - suffixLabels.length);
  return tail.every((label, index) => label === suffixLabels[index]);
}

// 返回登记中最具体的命名空间；没有匹配返回 null（即“不在本地登记范围”）。
export function matchNamespace(namespaces, name) {
  const normalized = normalizeName(name);
  let best = null;
  for (const namespace of namespaces) {
    if (!suffixMatches(normalized, namespace.suffix)) continue;
    if (best === null || labelsOf(namespace.suffix).length > labelsOf(best.suffix).length) {
      best = namespace;
    }
  }
  return best;
}

export function scopeOf(namespaces, name) {
  return matchNamespace(namespaces, name)?.scope ?? null;
}

// 应用是否被授权访问某个范围（登记在 app.namespaces 中）。
export function appAuthorized(lab, appId, scope) {
  const app = lab.apps[appId];
  return Boolean(app && app.namespaces.includes(scope));
}

// 公开范围在对端登记中的 context 名称为 open，内部范围与隧道同名。
const SCOPE_CONTEXT = { public: 'open' };

export function contextForScope(scope) {
  return SCOPE_CONTEXT[scope] ?? scope;
}

// 根据对端登记状态反查解析方/转发方，而不是依赖 ID 字符串约定。
// dns 对端的状态字段是 context，转发对端的状态字段是 network。
export function resolverFor(lab, scope) {
  const wanted = contextForScope(scope);
  const entry = Object.entries(lab.actors).find(
    ([, state]) => state.context === wanted,
  );
  return entry ? entry[0] : null;
}

export function forwarders(lab) {
  return Object.entries(lab.actors)
    .filter(([, state]) => typeof state.network === 'string')
    .map(([id, state]) => ({ id, network: state.network }));
}

export function forwarderForNetwork(lab, network) {
  return forwarders(lab).find((peer) => peer.network === network)?.id ?? null;
}

// 范围到承载网络：公开范围走物理网络，内部范围走对应隧道。
export function networkFor(scope, context) {
  if (scope === 'public') return context.physical;
  return `tun-${scope}`;
}

export function networkActive(network, context) {
  if (!network) return false;
  if (network === context.physical) return true;
  const tunnel = network.startsWith('tun-') ? network.slice(4) : null;
  return Boolean(tunnel && context.tunnels.includes(tunnel));
}

// 一次查询在给定上下文下的策略结论。
// reason 非 ok 时给出可审计的拒绝/暂缓原因。
export function decideLookup(lab, context, appId, name) {
  if (!lab.apps[appId]) {
    return { ok: false, reason: 'app-unknown', name: normalizeName(name) };
  }
  let normalized;
  try {
    normalized = normalizeName(name);
  } catch (error) {
    return { ok: false, reason: 'name-invalid', detail: error.message };
  }
  const namespace = matchNamespace(lab.namespaces, normalized);
  if (!namespace) {
    return { ok: false, reason: 'name-unregistered', name: normalized };
  }
  const scope = namespace.scope;
  if (!appAuthorized(lab, appId, scope)) {
    return {
      ok: false, reason: 'app-scope-denied', name: normalized, scope,
    };
  }
  const resolver = resolverFor(lab, scope);
  if (!resolver) {
    return { ok: false, reason: 'resolver-unregistered', scope };
  }
  const network = networkFor(scope, context);
  if (!networkActive(network, context)) {
    return {
      ok: false, reason: 'tunnel-unavailable', name: normalized, scope, network,
    };
  }
  return {
    ok: true,
    name: normalized,
    scope,
    resolver,
    network,
    revision: context.revision,
  };
}

// 别名链每一跳都要重新过授权：内部别名可以跨后缀，
// 但只有当前应用对目标命名空间也有授权才允许继续。
export function decideFollow(lab, context, appId, name) {
  return decideLookup(lab, context, appId, name);
}

// 解析材料各段有效期：任一段 TTL 到期，整条链失效。
export function chainExpiry(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  return Math.min(...segments.map((segment) => segment.expiresAt));
}

export function chainLive(segments, now) {
  const expiry = chainExpiry(segments);
  return expiry !== null && now < expiry;
}

// 转发前的策略复核：解析允许不等于路由允许。
// 公开来源缓存的地址不能承载内部分类名字的访问。
export function decideForward(lab, context, appId, resolution, now) {
  const name = normalizeName(resolution.name);
  const scope = scopeOf(lab.namespaces, name);
  if (scope === null) {
    return { ok: false, reason: 'name-unregistered', name };
  }
  if (!appAuthorized(lab, appId, scope)) {
    return { ok: false, reason: 'app-scope-denied', name, scope };
  }
  if (!chainLive(resolution.segments, now)) {
    return { ok: false, reason: 'ttl-expired', name };
  }
  // 来源校验（关键分流规则）：
  // 1. 内部分类的名字，整条别名链都不得包含公开来源的段——
  //    公共 DNS 已缓存的地址不能用于值守应用访问内部主机。
  // 2. 每一段的来源范围都必须仍在该应用的授权集合内。
  // 3. 最终地址段的承载网络必须当前有效（逐段网络检查在引擎侧执行）。
  const segmentScopes = [
    ...new Set(resolution.segments.map((segment) => segment.sourceScope)),
  ];
  if (scope !== 'public' && segmentScopes.includes('public')) {
    return {
      ok: false, reason: 'provenance-scope-mismatch', name,
      scope, segmentScopes,
    };
  }
  for (const segmentScope of segmentScopes) {
    if (!appAuthorized(lab, appId, segmentScope)) {
      return {
        ok: false, reason: 'provenance-scope-mismatch', name,
        scope, segmentScope, segmentScopes,
      };
    }
  }
  const finalSegment = resolution.segments[resolution.segments.length - 1];
  // 转发走最终地址段实际承载的网络：跨场馆别名链的终点可能在另一条隧道。
  const network = finalSegment.sourceNetwork;
  // 链上每一段经过的网络都必须仍然有效。
  const deadNetwork = resolution.segments
    .map((segment) => segment.sourceNetwork)
    .find((candidate) => !networkActive(candidate, context));
  if (deadNetwork) {
    return {
      ok: false, reason: 'tunnel-unavailable', name, scope,
      network: deadNetwork,
    };
  }
  const forwarder = forwarderForNetwork(lab, network);
  if (!forwarder) {
    // 例如公开物理网络当前是 cell，但只有 wifi 对端登记为公开转发方。
    return {
      ok: false,
      reason: 'public-network-unserved',
      name,
      scope,
      network,
    };
  }
  return { ok: true, name, scope, network, forwarder, address: finalSegment.value };
}
