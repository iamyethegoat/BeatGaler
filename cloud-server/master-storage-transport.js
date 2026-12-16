// Deadlines of a bounded MASTER session: connecting (connect + GetState) and closing.
const MASTER_TIMEOUTS = Object.freeze({
  connect: 15000,
  close: 3000,
});

// `task` receives a signal that aborts when the deadline expires.
async function withMasterDeadline(stage, timeouts, task) {
  const ms = timeouts[stage];
  const expiry = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Telegram MASTER ${stage} deadline exceeded.`);
          error.code = "MASTER_DEADLINE_EXCEEDED";
          expiry.abort(error);
          reject(error);
        }, ms);
      }),
      Promise.resolve(expiry.signal).then(task),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function createMasterTransport(Socket) {
  let socket;
  let sealed = false;

  return {
    networkSocket: class MasterSocket extends Socket {
      connect(...args) {
        // GramJS may construct another connection even with autoReconnect:false.
        if (sealed || socket) throw new Error("Telegram MASTER connection is closed.");
        socket = this;
        return super.connect(...args);
      }

      write(data) {
        if (sealed) throw new Error("Telegram MASTER connection is closed.");
        return super.write(data);
      }
    },
    async close(client) {
      // Seal before starting any asynchronous cleanup, including an in-progress connect.
      sealed = true;
      const results = await Promise.allSettled([
        Promise.resolve().then(() => socket?.close()),
        Promise.resolve().then(() => client.destroy()),
      ]);
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    },
  };
}

module.exports = { MASTER_TIMEOUTS, createMasterTransport, withMasterDeadline };
