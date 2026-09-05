const pLimit = require("../.core/p-limit-compat");

describe("p-limit compatibility helper", () => {
  test("指定した並列数を超えて実行しないこと", async () => {
    const limit = pLimit(2);
    let active = 0;
    let maxActive = 0;

    const tasks = Array.from({ length: 5 }, (_, index) =>
      limit(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return index;
      })
    );

    await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2, 3, 4]);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  test("不正な並列数を拒否すること", () => {
    expect(() => pLimit(0)).toThrow(TypeError);
    expect(() => pLimit(1.5)).toThrow(TypeError);
  });

  test("上限を下げても実行中処理とFIFO待ち行列を維持すること", async () => {
    const limit = pLimit(2);
    const started = [];
    const releases = [];
    const tasks = [0, 1, 2, 3].map((id) => limit(() => {
      started.push(id);
      return new Promise((resolve) => { releases[id] = () => resolve(id); });
    }));
    expect(started).toEqual([0, 1]);
    limit.concurrency = 1;
    releases[0]();
    await tasks[0];
    expect(started).toEqual([0, 1]);
    releases[1]();
    await tasks[1];
    expect(started).toEqual([0, 1, 2]);
    releases[2]();
    await tasks[2];
    expect(started).toEqual([0, 1, 2, 3]);
    releases[3]();
    await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2, 3]);
  });

  test("上限を上げると待機中の処理を開始し、不正な更新は元の上限を保つこと", async () => {
    const limit = pLimit(1);
    const started = [];
    const releases = [];
    const tasks = [0, 1, 2].map((id) => limit(() => {
      started.push(id);
      return new Promise((resolve) => { releases[id] = resolve; });
    }));
    expect(started).toEqual([0]);
    expect(() => { limit.concurrency = 0; }).toThrow(TypeError);
    expect(() => { limit.concurrency = 1.5; }).toThrow(TypeError);
    expect(limit.concurrency).toBe(1);
    limit.concurrency = 3;
    expect(started).toEqual([0, 1, 2]);
    releases.forEach((release) => release());
    await Promise.all(tasks);
  });

  test("失敗した処理の枠も解放し後続を実行すること", async () => {
    const limit = pLimit(1);
    const failed = limit(() => { throw new Error("conversion failed"); });
    const next = limit((value) => value, 42);
    await expect(failed).rejects.toThrow("conversion failed");
    await expect(next).resolves.toBe(42);
  });
});
