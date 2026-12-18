/** Visual QA only: the test doubles import node:crypto for hashes the fixtures never ask for. */
export function createHash(): never { throw new Error("node:crypto is not in the browser"); }
