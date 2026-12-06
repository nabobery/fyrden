export interface SqlStats {
  readonly read: number;
  readonly written: number;
}

type Cursor = SqlStorageCursor<Record<string, SqlStorageValue>>;

/**
 * Counts the rows that statements on `sql` read and write (only those whose
 * text matches `match`, when given) until `stop` puts `exec` back. A cursor
 * counts the rows it reads only as it is consumed (measured in local
 * workerd), so rows read after `stop` are not counted. The count may span
 * requests to the object, but not an eviction: a new instance has its own `sql`.
 */
export function countSql(sql: SqlStorage, match?: RegExp): { stop: () => SqlStats } {
  const exec = sql.exec;
  const total = { read: 0, written: 0 };
  const counted = (cursor: Cursor): Cursor => {
    let read = 0;
    let written = 0;
    const settle = () => {
      total.read += cursor.rowsRead - read;
      total.written += cursor.rowsWritten - written;
      read = cursor.rowsRead;
      written = cursor.rowsWritten;
    };
    const settling =
      <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A): R => {
        try {
          return fn(...args);
        } finally {
          settle();
        }
      };
    const iterator = <T>(inner: Iterator<T>): IterableIterator<T> => ({
      next: settling(() => inner.next()),
      [Symbol.iterator]() {
        return this;
      },
    });
    settle();
    return new Proxy(cursor, {
      get(target, property) {
        if (property === Symbol.iterator) return () => iterator(target[Symbol.iterator]());
        if (property === "raw") return () => iterator(target.raw());
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function"
          ? settling((...args: unknown[]) => Reflect.apply(value, target, args))
          : value;
      },
    });
  };
  (sql as { exec: unknown }).exec = (query: string, ...bindings: SqlStorageValue[]) => {
    const cursor = exec.call(sql, query, ...bindings);
    return match && !match.test(query) ? cursor : counted(cursor);
  };
  return {
    stop: () => {
      (sql as { exec: unknown }).exec = exec;
      return { ...total };
    },
  };
}

/**
 * Runs `work` in the caller's I/O context and counts what its statements on
 * `sql` read and wrote; `exec` is put back however `work` ends.
 */
export function withSqlStats<T>(
  sql: SqlStorage,
  work: () => Promise<T>,
): Promise<{ value: T } & SqlStats>;
export function withSqlStats<T>(sql: SqlStorage, work: () => T): { value: T } & SqlStats;
export function withSqlStats<T>(
  sql: SqlStorage,
  work: () => T | Promise<T>,
): ({ value: T } & SqlStats) | Promise<{ value: T } & SqlStats> {
  const counter = countSql(sql);
  let value: T | Promise<T>;
  try {
    value = work();
  } catch (error) {
    counter.stop();
    throw error;
  }
  if (!(value instanceof Promise)) return { value, ...counter.stop() };
  return value.then(
    (settled) => ({ value: settled, ...counter.stop() }),
    (error: unknown) => {
      counter.stop();
      throw error;
    },
  );
}
