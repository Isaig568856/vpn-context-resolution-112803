# VPN 使用范围与 DNS 分流

平板的组织授权和网络环境由不同的提供方登记。解析方及转发方均为回环对端。

## 资料约定

命名空间用按 DNS 标签匹配的最具体后缀划分，名称匹配时大小写不敏感，末尾的根点可以省略。 `scope` 指定解析范围， `apps` 给出应用允许访问的范围。没有匹配的名称不在本地登记范围。公开 DNS 走物理网络，内部 DNS 和对应服务由所属范围的隧道承载。 `contexts` 报告物理网络和有效隧道及其整体修订， `records` 是模拟解析的别名或 IPv4 地址。TTL 从对端结果的应答时间开始，以秒计。
解析方收到 `lookup` 后可以稍后提供结果，按查询编号及上下文关联。转发方接收 `forward` 并记录所选网络、地址、服务名、应用以及授权所依据的解析材料。对端的记录可用来区分解析完成与实际发出了转发。无需安装隧道接口。

## 回环对端

`fixtures/peer.mjs` 的 `startPeers()` 启动内置对端。用 `GET /actors/{id}` 读取对端 ID、代际和业务状态。向 `POST /actors/{id}/messages` 发送 JSON，带本次消息 ID `id`、用途 `kind` 及业务字段。可带 `ifGeneration` 表明操作依据哪个对端代。代际已变返回 409。对端在线时默认返回 202 收件确认，现场变化另有状态。

模拟器调用方可用 `publish(id, state)` 更新现场状态，用 `setOnline(id, online)` 改变可达性，用 `nextReply(id, { state, disconnect, status, body })` 安排下一次来件的可选现场状态变化及响应。选择断开时可以先更新现场状态，再取消 HTTP 响应。 `received(id)` 返回对端实际接到的消息。模拟器不产生控制决策。

## 本地运行

使用 Node.js 22.23.4 和 npm 10。依赖 Node.js 内置模块。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
```

命令运行回环对端、检查协议收件与状态读取并核对项目资料。
