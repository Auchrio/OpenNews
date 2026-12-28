export function createTaskPool(limit) {
  const queue = [];
  const max = Math.max(1, limit);
  let active = 0;

  const abortError = (signal) => {
    if (signal && signal.reason instanceof Error) return signal.reason;
    return new DOMException("Aborted", "AbortError");
  };

  const pump = () => {
    while (active < max && queue.length) {
      const task = queue.shift();
      if (task.signal && task.signal.aborted) {
        task.reject(abortError(task.signal));
        continue;
      }
      active += 1;
      Promise.resolve()
        .then(() => task.run(task.signal))
        .then(task.resolve, task.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };

  return {
    run(run, signal) {
      return new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
          reject(abortError(signal));
          return;
        }
        queue.push({ run, signal, resolve, reject });
        pump();
      });
    },
    clear(reason = "Aborted") {
      const error = new DOMException(reason, "AbortError");
      for (const task of queue.splice(0)) task.reject(error);
    },
    get pending() {
      return queue.length;
    }
  };
}
