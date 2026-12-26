function validateConcurrency(concurrency) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new TypeError("Expected concurrency to be a positive integer");
  }
}

function pLimit(concurrency, { getBackgroundConcurrency = (total) => total } = {}) {
  validateConcurrency(concurrency);

  const queue = [];
  const backgroundQueue = [];
  let activeCount = 0;
  let activeBackgroundCount = 0;

  const drain = () => {
    while (activeCount < concurrency) {
      const job = queue.shift() ?? (activeBackgroundCount < getBackgroundConcurrency(concurrency)
        ? backgroundQueue.shift()
        : undefined);
      if (!job) break;
      run(job);
    }
  };

  const run = async ({ fn, args, background, resolve, reject }) => {
    activeCount++;
    if (background) activeBackgroundCount++;
    try {
      resolve(await fn(...args));
    } catch (error) {
      reject(error);
    } finally {
      activeCount--;
      if (background) activeBackgroundCount--;
      drain();
    }
  };

  const enqueue = (job, targetQueue) =>
    new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
      targetQueue.push(job);
      drain();
    });

  const limit = (fn, ...args) => enqueue({ fn, args, background: false }, queue);
  limit.background = (fn, ...args) => {
    const job = { fn, args, background: true };
    const promise = enqueue(job, backgroundQueue);
    return {
      promise,
      promote() {
        const index = backgroundQueue.indexOf(job);
        if (index === -1) return;
        backgroundQueue.splice(index, 1);
        job.background = false;
        queue.push(job);
        drain();
      },
    };
  };

  Object.defineProperty(limit, "concurrency", {
    get: () => concurrency,
    set(value) {
      validateConcurrency(value);
      concurrency = value;
      // 引き下げ時は既存処理が減るまで待ち、引き上げ時は空いた枠を即時利用する。
      drain();
    },
  });
  return limit;
}

module.exports = pLimit;
