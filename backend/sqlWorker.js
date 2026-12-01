// Runs one read-only query on its own thread, so a slow one can be stopped without freezing the
// backend. Started by results.js, which has already checked that the text is a single SELECT.

import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

const { file, sql, maxRows } = workerData;
try {
  const db = new DatabaseSync(file, { readOnly: true }); // the database cannot be changed through this connection
  const started = performance.now();
  const statement = db.prepare(sql);
  const columns = statement.columns().map((c) => c.name);
  const rows = [];
  let more = false;
  for (const row of statement.iterate()) {
    if (rows.length >= maxRows) {
      more = true;
      break;
    }
    rows.push(
      columns.map((name) => {
        const value = row[name];
        if (value === null || value === undefined) return null;
        if (typeof value === "bigint") return value.toString();
        if (value instanceof Uint8Array) return "(binary data)";
        return value;
      })
    );
  }
  parentPort.postMessage({ outcome: { columns, rows, more, ms: Math.round(performance.now() - started) } });
} catch (err) {
  parentPort.postMessage({ outcome: { error: err.message } });
}
