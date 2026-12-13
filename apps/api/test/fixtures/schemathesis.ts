import worker from "../../src/index.js";

export * from "../../src/index.js";

const emptyDataset: AnalyticsSQLBinding = {
  async query() {
    return { data: [], rows: 0, statistics: { elapsed_ms: 0, rows_read: 0, bytes_read: 0 } };
  },
};

export default {
  ...worker,
  fetch(request, env, ctx) {
    return worker.fetch(request, { ...env, ANALYTICS_SQL: emptyDataset }, ctx);
  },
} satisfies ExportedHandler<Env>;
