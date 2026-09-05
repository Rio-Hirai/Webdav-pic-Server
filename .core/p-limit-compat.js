function validateConcurrency(concurrency) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new TypeError("Expected concurrency to be a positive integer");
  }
}

function pLimit(concurrency) {
  validateConcurrency(concurrency);

  const queue = [];
  let activeCount = 0;

  const drain = () => {
    while (activeCount < concurrency && queue.length > 0) {
      queue.shift()();
    }
  };

  const run = async (fn, resolve, args) => {
    activeCount++;
    try {
      resolve(await fn(...args));
    } catch (error) {
      resolve(Promise.reject(error));
    } finally {
      activeCount--;
      drain();
    }
  };

  const enqueue = (fn, resolve, args) => {
    queue.push(run.bind(undefined, fn, resolve, args));
    drain();
  };

  const limit = (fn, ...args) =>
    new Promise((resolve) => {
      enqueue(fn, resolve, args);
    });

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
