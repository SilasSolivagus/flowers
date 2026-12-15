import { beforeEach, expect, it, vi } from 'vitest';
import {
  clearConfigSheetCache, listConfigItemsForRequirement, verifyConfigItemsInSheet,
} from '../src/core/sheet/config-sheet.js';
import type { Runner } from '../src/core/notify/wecom.js';

const req = { number: 12, title: '权益调整' };
const records = [
  { record_id: 'a', values: { 所属需求: [{ text: 'pan-12 发布' }], 备注: [{ text: '原备注' }] } },
  { record_id: 'b', values: { 所属需求: ' 权益调整 ', 自检状态: [{ id: 'st_prod_ok' }] } },
  { record_id: 'c', values: { 所属需求: 'PAN-123' } },
];

function runner() {
  return vi.fn<Runner>(async (_bin, argv) => ({
    exitCode: 0, spawnError: null, timedOut: false, stderr: '',
    stdout: JSON.stringify(argv[2] === 'list' ? { errcode: 0, records } : { errcode: 0 }),
  }));
}

beforeEach(clearConfigSheetCache);

it('编号精确匹配、标题匹配，且不同需求共享原始记录缓存', async () => {
  const run = runner();
  const opts = { run, bin: 'test-cli' };
  const list = await listConfigItemsForRequirement(req, opts);
  expect(list.pendingItems.map(item => item.recordId)).toEqual(['a']);
  expect(list.passedItems.map(item => item.recordId)).toEqual(['b']);
  const other = await listConfigItemsForRequirement({ number: 123, title: '其他' }, opts);
  expect(other.items.map(item => item.recordId)).toEqual(['c']);
  expect(run).toHaveBeenCalledTimes(1);
  await listConfigItemsForRequirement(req, { ...opts, refresh: true });
  expect(run).toHaveBeenCalledTimes(2);
});

it('拒绝勾选其他需求的记录，且不会发出写请求', async () => {
  const run = runner();
  await expect(verifyConfigItemsInSheet(req, ['a', 'c'], { name: '吕品', wecomUserId: null },
    { run, bin: 'test-cli' })).rejects.toMatchObject({ code: 'invalid' });
  expect(run).toHaveBeenCalledTimes(1);
});

it.each([null, 'lvpin'])('写入确认人、核算剩余项并清缓存（企微身份 %s）', async wecomUserId => {
  const run = runner();
  const opts = { run, bin: 'test-cli' };
  const result = await verifyConfigItemsInSheet(req, ['a'], { name: '吕品', wecomUserId }, opts);
  expect(result).toMatchObject({ updatedCount: 1, totalCount: 2, allPassed: true, remainingItems: [] });
  const argv = run.mock.calls[1]![1];
  expect(argv.slice(0, 4)).toEqual(['smartsheet', 'records', 'update', '--json']);
  const values = wecomUserId
    ? { 操作人: [{ user_id: wecomUserId }] }
    : { 备注: [{ type: 'text', text: '原备注\nFlowers确认人：吕品' }] };
  expect(JSON.parse(argv[4]!)).toMatchObject({
    key_type: 'CELL_VALUE_KEY_TYPE_FIELD_TITLE',
    records: [{ record_id: 'a', values: { ...values, 自检状态: [{ id: 'st_pre_ok', text: '预发已通过' }] } }],
  });
  await listConfigItemsForRequirement(req, opts);
  expect(run).toHaveBeenCalledTimes(3);
});

it('部分确认只返回剩余待检项，重试保留已有确认人备注', async () => {
  const run = runner();
  const pending = [
    { record_id: 'd', values: { 所属需求: 'PAN-12', 备注: '原备注\nFlowers确认人：吕品' } },
    ...records,
  ];
  run.mockResolvedValueOnce({
    exitCode: 0, spawnError: null, timedOut: false, stderr: '',
    stdout: JSON.stringify({ errcode: 0, records: pending }),
  });
  const result = await verifyConfigItemsInSheet(req, ['d', 'd'], { name: '吕品', wecomUserId: null },
    { run, bin: 'test-cli' });
  expect(result).toMatchObject({ updatedCount: 1, totalCount: 3, allPassed: false });
  expect(result.remainingItems.map(item => item.recordId)).toEqual(['a']);
  const payload = JSON.parse(run.mock.calls[1]![1][4]!);
  expect(payload.records[0].values).not.toHaveProperty('备注');
});
