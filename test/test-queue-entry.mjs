// 0.44 队列条目身份：重复曲目 entryId 区分、对齐精确命中、旧队列迁移、300 窗口
import {
  ensureQueueEntryIds, findQueueEntryIndex, persistedQueueWindow, newQueueEntryId,
} from '../app/src/main/assets/www/src/core/queue-entry.js';
let pass = 0, fail = 0;
const check = (n, c) => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); c ? pass++ : fail++; };

const song = { id: 'netease:1', source: 'netease', sourceId: '1', title: 'A', artist: 'B' };
let seq = 0;
const makeId = () => `qe_test_${++seq}`;

// 旧队列迁移：无 entryId 的重复曲目补齐且互不相同
const migrated = ensureQueueEntryIds([song, { ...song }, { ...song, id: 'netease:2', sourceId: '2' }], makeId);
check('旧队列补齐 entryId', migrated.every((t) => t.queueEntryId));
check('重复曲目 entryId 区分', new Set(migrated.map((t) => t.queueEntryId)).size === 3);
check('迁移不改入参', !('queueEntryId' in song));

// 已有唯一 entryId 保留，重复/非法换新
seq = 100;
const repaired = ensureQueueEntryIds([
  { ...song, queueEntryId: 'keep-me' },
  { ...song, queueEntryId: 'keep-me' },
  { ...song, queueEntryId: '' },
  { ...song, queueEntryId: 42 },
], makeId);
check('唯一 entryId 保留', repaired[0].queueEntryId === 'keep-me');
check('重复/空/非字符串 entryId 修复', new Set(repaired.map((t) => t.queueEntryId)).size === 4
  && repaired.slice(1).every((t) => t.queueEntryId.startsWith('qe_test_')));

// 对齐：entryId 精确命中第二个重复项（当前下标在第一条也不串）
check('align 精确命中第二条重复项',
  findQueueEntryIndex(migrated, migrated[1].queueEntryId, 0) === 1);
check('align 精确命中第一条', findQueueEntryIndex(migrated, migrated[0].queueEntryId, 1) === 0);
// 旧 mediaId=track.id：优先当前下标，否则首个
check('旧 mediaId 优先当前下标不跳回', findQueueEntryIndex(migrated, 'netease:1', 1) === 1);
check('旧 mediaId 当前不匹配取首个', findQueueEntryIndex(migrated, 'netease:1', 2) === 0);
check('旧 mediaId 无当前下标取首个', findQueueEntryIndex(migrated, 'netease:1') === 0);
check('队列外 mediaId 返回 -1', findQueueEntryIndex(migrated, 'netease:999', 0) === -1);
check('空 mediaId 返回 -1', findQueueEntryIndex(migrated, '', 0) === -1);

// newQueueEntryId 唯一性（同毫秒连发靠随机段）
check('连发 entryId 不重复', new Set(Array.from({ length: 200 }, newQueueEntryId)).size === 200);

// 300 窗口：index 平移语义
const big = Array.from({ length: 500 }, (_, i) => ({ id: `netease:${i}`, queueEntryId: `qe_${i}` }));
const w1 = persistedQueueWindow(big, 240);
check('窗口长度 300', w1.queue.length === 300);
check('窗口 start=index-50', w1.start === 190 && w1.queue[0].queueEntryId === 'qe_190');
check('窗口内 index 平移', w1.index === 50 && w1.queue[w1.index].queueEntryId === 'qe_240');
const w2 = persistedQueueWindow(big, 499);
check('窗口尾部封顶', w2.start === 200 && w2.index === 299 && w2.queue[299].queueEntryId === 'qe_499');
const w3 = persistedQueueWindow(big, 10);
check('窗口头部不越界', w3.start === 0 && w3.index === 10);
const w4 = persistedQueueWindow(big.slice(0, 300), 299);
check('恰 300 不截断', w4.queue.length === 300 && w4.start === 0 && w4.index === 299);
const w5 = persistedQueueWindow(big, -1);
check('index 非法窗口从头、index 原样', w5.start === 0 && w5.index === -1 && w5.queue.length === 300);

console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
