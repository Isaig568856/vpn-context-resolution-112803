// 可注入的时钟。演练使用虚拟时钟，让“迟到的应答”“TTL 到期”“网络切换”
// 都在确定的时间线上发生，而不必真的等待秒级计时器。

export class WallClock {
  now() {
    return Math.floor(Date.now() / 1000);
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export class VirtualClock {
  #now;
  #jobs = [];
  #seq = 0;

  constructor(start = 0) {
    this.#now = start;
  }

  now() {
    return this.#now;
  }

  // ms 为毫秒；内部时间轴以秒计（与 TTL、context.at 一致），换算后入队。
  sleep(ms) {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('延迟必须是非负有限数');
    return new Promise((resolve) => {
      this.#jobs.push({ at: this.#now + ms / 1000, seq: this.#seq++, run: resolve });
    });
  }

  // 推进 ms 毫秒；内部时间轴以秒计。作业 resolve 后新排进来的任务
  // 只要不晚于目标时间也会执行。
  async advance(ms) {
    const target = this.#now + ms / 1000;
    // 逐作业推进：每个 await 后微任务（如 sleep 之后的下一步排队）有机会运行，
    // 再重新计算就绪集合，避免把“作业链上的后继”遗漏在目标时间之外。
    for (;;) {
      const next = this.#jobs
        .filter((job) => job.at <= target)
        .sort((a, b) => (a.at - b.at) || a.seq - b.seq)[0];
      if (!next) break;
      this.#jobs = this.#jobs.filter((job) => job !== next);
      this.#now = next.at;
      await next.run();
    }
    this.#now = target;
  }

  pending() {
    return this.#jobs.length;
  }
}
