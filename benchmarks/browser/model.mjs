export const days = 12;
export const rowsPerDay = 8192;
export const eventCount = days * rowsPerDay;
export const historicalCount = eventCount / 2;
export const deleteCount = 32768;
export const fileRows = 4096;
export const shardCount = 40;
export const accountCount = 4096;
export const segmentCount = 8;
export const eventKinds = ['view', 'cart', 'purchase', 'refund'];
export const eventFields = [
  { id: 1, name: 'id', type: 'int', required: true },
  { id: 2, name: 'day', type: 'int', required: true },
  { id: 3, name: 'account', type: 'int', required: true },
  { id: 4, name: 'amount', type: 'int', required: true },
  { id: 5, name: 'kind', type: 'string', required: true },
  { id: 6, name: 'country', type: 'string', required: true },
  { id: 7, name: 'note', type: 'string', required: false },
  {
    id: 8, name: 'device', required: false,
    type: { type: 'struct', fields: [
      { id: 9, name: 'channel', type: 'string', required: true },
      { id: 10, name: 'version', type: 'int', required: true },
    ] },
  },
];
export const accountFields = [
  { id: 1, name: 'account', type: 'int', required: true },
  { id: 2, name: 'segment', type: 'int', required: true },
];
export const draftFields = eventFields.slice(0, 4);
export const schema = (fields) => ({
  type: 'struct', 'schema-id': 0, fields,
});
export const identifier = (name) => ({ namespace: ['shop'], name });
export const hourlyBatchSize = 4096;

export function eventRow(id) {
  const day = Math.floor(id / rowsPerDay);
  return {
    id,
    day,
    account: (id * 37 + day * 11) % (accountCount + 40),
    amount: (id * 113 + day * 17) % 150003,
    kind: eventKinds[(id * 7 + day) % eventKinds.length],
    country: ['DE', 'FR', 'GB', 'US', 'CA', 'JP'][(id * 17 + day) % 6],
    note: id % 11 === 0 ? null : `promotion-${id % 199}-order-${id}`,
    device: id % 19 === 0 ? null : {
      channel: ['web', 'ios', 'android'][(id + day) % 3],
      version: 10 + (id % 29),
    },
  };
}

export function draftRow(id) {
  const { day, account, amount } = eventRow(id);
  return { id, day, account, amount };
}

export function eventRows(start, count) {
  return Array.from({ length: count }, (_, offset) => eventRow(start + offset));
}

export const segmentFor = (account) => (account * 53) % segmentCount;
export const narrowColumns = ['id', 'day', 'amount'];
export const wideColumns = eventFields.map(({ name }) => name);
export const select = (rows, columns) =>
  rows.map((row) => columns.map((column) => row[column]));

export const isPositionDeleted = (id) => id % 11 === 0;
export const isEqualityDeleted = (id) => id % 13 === 0;
export const restoredRow = { ...eventRow(0), amount: 4242 };
