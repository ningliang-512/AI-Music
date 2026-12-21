// 0.48 DNA 第 1 步：DB v1->v2 迁移 fixture / finalize 幂等 / payload / 原生静态核对
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

globalThis.localStorage = {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
  key: () => null, get length() { return 0; },
};
globalThis.window = globalThis;
const { statsPayload } = await import('../app/src/main/assets/www/src/core/stats.js');

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const storeKt = read('../app/src/main/java/com/ning/sonic/PlayStatsStore.kt');
const svcKt = read('../app/src/main/java/com/ning/sonic/PlaybackService.kt');
const bridgeKt = read('../app/src/main/java/com/ning/sonic/StatsBridge.kt');
const reasonKt = read('../app/src/main/java/com/ning/sonic/StatsEndReason.kt');

// payload：entryId/access 归一
const p1 = statsPayload({ source: 'qqmusic', sourceId: '1', queueEntryId: 'e-9', access: 'vip' });
check('payload entryId=queueEntryId', p1.entryId === 'e-9');
check('payload access vip 保留', p1.access === 'vip');
check('payload access 伪造 free 归一 null',
  statsPayload({ source: 'x', sourceId: '2', access: 'free' }).access === null);
check('payload 无 entry/access 默认空/null',
  statsPayload({ source: 'x', sourceId: '2' }).entryId === ''
  && statsPayload({ source: 'x', sourceId: '2' }).access === null);

// 迁移 fixture：v1 旧库 -> 抽取 Kotlin 里的 ALTER 逐条执行 -> v2
const alters = [...storeKt.matchAll(/"(ALTER TABLE events ADD COLUMN [^"]+)"/g)].map((m) => m[1]);
check('迁移 ALTER 四列齐全', alters.length === 4, alters.join(' | '));
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, track_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '', artist TEXT NOT NULL DEFAULT '',
  album TEXT NOT NULL DEFAULT '', artwork TEXT NOT NULL DEFAULT '',
  duration_sec INTEGER NOT NULL DEFAULT 0, started_at_ms INTEGER NOT NULL DEFAULT 0,
  listened_ms INTEGER NOT NULL DEFAULT 0, counted INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0)`);
db.exec(`INSERT INTO events (track_key,source,source_id,title,artist,duration_sec,
  started_at_ms,listened_ms,counted,deleted) VALUES
  ('qqmusic:1','qqmusic','1','晴天','周杰伦',269,1000,60000,1,0),
  ('netease:2','netease','2','夜曲','周杰伦',226,2000,10000,0,0)`);
const before = db.prepare(
  'SELECT COALESCE(SUM(listened_ms),0) ms, COALESCE(SUM(counted),0) plays, COUNT(*) n FROM events WHERE deleted=0',
).get();
for (const sql of alters) db.exec(sql);
const cols = db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
check('v2 四列存在', ['end_reason', 'entry_id', 'access', 'end_position_ms']
  .every((c) => cols.includes(c)), cols.join(','));
const old = db.prepare('SELECT * FROM events ORDER BY id').all();
check('旧行 end_reason/access 保持 NULL', old.every((r) => r.end_reason === null && r.access === null));
check("旧行 entry_id='' end_position_ms=0",
  old.every((r) => r.entry_id === '' && r.end_position_ms === 0));
const after = db.prepare(
  'SELECT COALESCE(SUM(listened_ms),0) ms, COALESCE(SUM(counted),0) plays, COUNT(*) n FROM events WHERE deleted=0',
).get();
check('迁移后统计不回归', before.ms === after.ms && before.plays === after.plays && before.n === after.n,
  JSON.stringify(after));

// finalize 幂等：与 PlayStatsStore.finalize 同一 UPDATE 语义
check('finalize SQL 幂等守卫', storeKt.includes('"id=? AND end_reason IS NULL"')
  && storeKt.includes('@Synchronized\n    fun finalize'));
const fin = db.prepare(
  'UPDATE events SET end_reason=?, end_position_ms=? WHERE id=? AND end_reason IS NULL');
check('finalize 首次写入 1 行', fin.run('manual_next', 12345, 1).changes === 1);
check('finalize 二次不覆盖 0 行', fin.run('completed', 99999, 1).changes === 0);
const r1 = db.prepare('SELECT end_reason, end_position_ms FROM events WHERE id=1').get();
check('finalize 保留先行原因与位置', r1.end_reason === 'manual_next' && r1.end_position_ms === 12345);
// backfill unknown：非当前 NULL 行回填，当前除外
const back = db.prepare(
  "UPDATE events SET end_reason='unknown' WHERE end_reason IS NULL AND id<>?");
check('backfill 只回填非当前孤儿', back.run(2).changes === 0 && back.run(999).changes === 1);
check('updateTrack 不改写已 finalize', storeKt.includes(
  '"events", valuesFrom(obj), "id=? AND end_reason IS NULL"'));

// 原生静态核对：版本/九种原因/入口挂载/日志格式
check('DB_VERSION=2', storeKt.includes('DB_VERSION = 2'));
check('onCreate 含四列', ['end_reason TEXT', "entry_id TEXT NOT NULL DEFAULT ''",
  'access TEXT', 'end_position_ms INTEGER NOT NULL DEFAULT 0']
  .every((c) => storeKt.includes(c)));
check('九种原因齐全', ['completed', 'manual_next', 'manual_prev', 'manual_select',
  'interrupted', 'error_skip', 'sleep_stop', 'queue_end', 'unknown']
  .every((r) => reasonKt.includes(`"${r}"`)));
check('requestAdvance 挂判定', svcKt.includes('StatsEndReason.forAdvance('));
check('sleep_stop 统一入口 finalize', svcKt.includes('finalizeCurrentEvent(StatsEndReason.SLEEP_STOP)'));
check('error 委托 pending', svcKt.includes('notePendingEndReason(StatsEndReason.ERROR_SKIP)'));
check('onDestroy unknown', svcKt.includes('finalizeCurrentEvent(StatsEndReason.UNKNOWN)'));
check('onCreate backfill', svcKt.includes('backfillUnknown(PlayStatsStore.currentEventId(this))'));
check('暂停打点', svcKt.includes('pauseStartedMonoMs = PlayStatsStore.monoNow()'));
check('finalize 日志一行格式', svcKt.includes(
  '"stats finalize id=$id reason=$reason listenedMs=${r.listenedMs} "'));
check('beginNativeStats entry/access', svcKt.includes('.put("entryId", entry.entryId)')
  && svcKt.includes('.put("access", entry.access ?: JSONObject.NULL)'));
check('桥 statsBegin 先 finalize 旧事件', bridgeKt.includes('svc.beforeStatsBegin('));
check('桥换源已终止改 begin 新事件', bridgeKt.includes('beganNew'));

console.log(`\ntest-stats-end-reason: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
