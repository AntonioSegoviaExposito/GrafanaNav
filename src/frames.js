// Validate column lengths before converting a frame to rows or metric samples.
export function frameColumns(frame) {
  const fields = frame?.schema?.fields;
  const columns = frame?.data?.values;
  if (!Array.isArray(fields) || !Array.isArray(columns) || fields.length !== columns.length ||
      columns.some(c => !Array.isArray(c) || c.length !== columns[0].length)) {
    throw new Error('Invalid Grafana data frame.');
  }
  return { fields, columns };
}

export function frameRows(frame) {
  const { fields, columns } = frameColumns(frame);
  return Array.from({ length: columns[0]?.length ?? 0 }, (_, i) =>
    Object.fromEntries(fields.map(({ name }, j) => [name, columns[j][i]])));
}

export function pageOf(rows, { page = 1, limit = 25 }) {
  const start = (page - 1) * limit;
  return {
    total: rows.length, page,
    nextPage: start + limit < rows.length ? page + 1 : undefined,
    items: rows.slice(start, start + limit),
  };
}
