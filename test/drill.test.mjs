import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcile, runDrills } from '../src/drill/run.mjs';

test('两轮回环演练的全部检查与对账均通过', async () => {
  const result = await runDrills();
  assert.equal(result.reports.length, 2);
  for (const report of result.reports) {
    const failed = report.checks.filter((check) => !check.pass);
    assert.deepEqual(
      failed, [],
      `${report.name} 存在失败检查: ${failed.map((check) => check.name).join('、')}`,
    );
    assert.equal(report.reconciliation.allChecksPassed, true);
    assert.equal(report.reconciliation.balanced, true);
  }

  const [timeline, disconnect] = result.reports;

  // 演练一：三个解析方都有真实收件，三个转发方各自只收到对应网络的工作。
  assert.ok(timeline.counters.peerMessages['east-dns'].length >= 2);
  assert.ok(timeline.counters.peerMessages['west-dns'].length >= 1);
  assert.ok(timeline.counters.peerMessages['public-dns'].length >= 1);
  assert.ok(timeline.counters.peerMessages['public-forward'].length >= 1);
  assert.ok(timeline.counters.peerMessages['east-forward'].length >= 1);
  assert.ok(timeline.counters.peerMessages['west-forward'].length >= 1);
  // duty 被别名授权挡住，west-dns 没有 duty 的查询。
  assert.equal(
    timeline.counters.peerMessages['west-dns']
      .filter((message) => message.kind === 'lookup' && message.name === 'svc.edge.guide.example')
      .filter((message) => message.id).length >= 1, true,
  );

  // 演练二：公开解析方从未收到内部名字，断连数量计入对账。
  const publicLookups = disconnect.counters.peerMessages['public-dns']
    .filter((message) => message.kind === 'lookup');
  assert.ok(publicLookups.every((message) => !message.name.includes('ops.')));
  assert.ok(disconnect.counters.audit.forwardUnreachable >= 1);
  assert.ok(disconnect.counters.audit.lookupFailed >= 1);

  // 对账函数本身的平衡判定。
  assert.equal(reconcile(timeline).balanced, true);
});
