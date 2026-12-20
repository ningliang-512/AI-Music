// Sonic 0.28 单测：响度增益公式镜像 + 覆盖去重镜像 + Kotlin/JS 静态核对。
// 规则镜像 ≠ 原生执行链验证，真机证据见交付报告。
import { readFileSync } from 'node:fs';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};

/* ---- 公式镜像（LoudnessProcessor.kt targetGainLinear） ---- */
const TARGET = -16;
const TIERS = { gentle: [0.5, 3, -6], standard: [0.75, 6, -9], strong: [1.0, 9, -12] };
const gain = (measured, tier = 'standard', peakDb = -99) => {
  const [scale, up, down] = TIERS[tier];
  let g = Math.min(up, Math.max(down, (TARGET - measured) * scale));
  if (peakDb > -40 && g > -1 - peakDb) g = Math.max(down, -1 - peakDb);
  return g;
};
check('标准档 -18dB → +1.5dB（审查修正期望）', gain(-18) === 1.5);
check('标准档 -24dB → +6dB 封顶', gain(-24) === 6);
check('标准档 -30dB → +6dB 封顶', gain(-30) === 6);
check('轻柔档 -24dB → +3dB 封顶', gain(-24, 'gentle') === 3);
check('强力档 -10dB → -6dB', gain(-10, 'strong') === -6);
check('峰值保护：峰值 -2dB 时增益 ≤ +1dB', gain(-24, 'standard', -2) === 1);
check('已达目标 → 0dB', gain(-16) === 0);

/* ---- 覆盖区间去重镜像 ---- */
const merge = (ivs) => {
  const out = [];
  for (const [s, e] of ivs.sort((a, b) => a[0] - b[0])) {
    if (out.length && s <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], e);
    else out.push([s, e]);
  }
  return out.reduce((n, [s, e]) => n + e - s, 0);
};
check('同段循环三次覆盖不重复', merge([[0, 100], [0, 100], [0, 100]]) === 100);
check('拖动重叠合并', merge([[0, 100], [50, 150]]) === 150);
check('不连续段相加', merge([[0, 100], [200, 300]]) === 200);

/* ---- 静态核对 ---- */
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const kt = read('../app/src/main/java/com/ning/sonic/LoudnessProcessor.kt');
const svc = read('../app/src/main/java/com/ning/sonic/PlaybackService.kt');
const backup = read('../app/src/main/assets/www/src/core/backup.js');
check('仅 PCM16 激活', kt.includes('ENCODING_PCM_16BIT'));
check('80% 覆盖才落缓存', kt.includes('coverage >= 0.8'));
check('极短曲目不学习', kt.includes('durationMs < 30_000'));
check('独立库 sonic_loudness.db', kt.includes('sonic_loudness.db'));
check('算法版本作废旧缓存', kt.includes('ALGO_VERSION'));
check('处理链注入 setAudioProcessors', svc.includes('setAudioProcessors(arrayOf(loudness))'));
check('欠载计数', svc.includes('onAudioUnderrun'));
check('开关进备份白名单', backup.includes("'loudnessEnabled'") && backup.includes("'loudnessStrength'"));
check('增益缓存不进备份', !backup.includes('track_loudness') && !backup.includes('loudnessDb'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
