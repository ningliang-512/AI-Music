// Sonic 0.18 单测：EQ 映射/预设/clamp 规则镜像（EqualizerController.kt）
// + Kotlin/JS 静态核对。规则镜像 ≠ 原生执行链验证，真机证据见 docs 0.18 章。
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};

/* ---- 规则镜像（与 EqualizerController.kt 同定义） ---- */
const CENTERS = [60_000, 230_000, 910_000, 3_600_000, 14_000_000];
const bandsOf = (...levels) => CENTERS.map((c, i) => ({ centerMilliHz: c, levelMb: levels[i] ?? 0 }));
const PRESETS = {
  '平直': bandsOf(0, 0, 0, 0, 0),
  '流行': bandsOf(-100, 200, 400, 200, -100),
  '摇滚': bandsOf(500, 300, -200, 300, 500),
  '人声': bandsOf(-200, 0, 400, 400, 100),
  '低音增强': bandsOf(700, 500, 100, 0, 0),
  '高音增强': bandsOf(-200, -100, 0, 400, 600),
};
const logDistance = (a, b) => (a <= 0 || b <= 0)
  ? Number.MAX_VALUE : Math.abs(Math.log(a / b));
const clampMb = (v, min, max) => Math.min(max, Math.max(min, v));
const mapToDevice = (saved, deviceCenters, min = -1500, max = 1500) =>
  deviceCenters.map((center) => {
    const nearest = saved.reduce((best, b) =>
      (logDistance(b.centerMilliHz, center) < logDistance(best.centerMilliHz, center) ? b : best));
    return clampMb(nearest.levelMb, min, max);
  });

/* 标准 5 段设备（Find X9 Pro 实测中心频率）：预设原样套用 */
check('标准5段摇滚原样', mapToDevice(PRESETS['摇滚'], CENTERS).join() === '500,300,-200,300,500');
check('标准5段平直全零', mapToDevice(PRESETS['平直'], CENTERS).every((v) => v === 0));
check('低音增强低频最高', (() => { const v = mapToDevice(PRESETS['低音增强'], CENTERS); return v[0] > v[1] && v[1] > v[2]; })());

/* 非标准频段：按最接近中心频率（对数距离）映射 */
check('3段设备就近映射', mapToDevice(PRESETS['摇滚'], [100_000, 1_000_000, 10_000_000]).join() === '500,-200,500');
check('对数距离非线性距离', (() => {
  // 500Hz 对 230/910：对数距离更近 910？ ln(500/230)=0.78, ln(910/500)=0.60 → 910
  const saved = [{ centerMilliHz: 230_000, levelMb: 111 }, { centerMilliHz: 910_000, levelMb: 222 }];
  return mapToDevice(saved, [500_000])[0] === 222;
})());
check('保存配置跨设备恢复映射', (() => {
  const saved = bandsOf(600, 0, 0, 0, -600);
  return mapToDevice(saved, [50_000, 16_000_000]).join() === '600,-600';
})());

/* clamp 到设备范围 */
check('clamp 上限', clampMb(9999, -1500, 1500) === 1500);
check('clamp 下限', clampMb(-9999, -1500, 1500) === -1500);
check('窄范围设备 clamp', mapToDevice(PRESETS['低音增强'], CENTERS, -1000, 1000)[0] === 700
  && mapToDevice(bandsOf(1500, 0, 0, 0, 0), CENTERS, -1000, 1000)[0] === 1000);

/* 预设数值都在典型 ±15dB 内、中心频率齐全 */
check('预设数值不超±15dB', Object.values(PRESETS).flat().every((b) => Math.abs(b.levelMb) <= 1500));
check('预设中心频率为标准5段', Object.values(PRESETS).every((p) =>
  p.map((b) => b.centerMilliHz).join() === CENTERS.join()));

/* ---- 静态核对：Kotlin/JS 接线 ---- */
const kt = readFileSync(new URL('../app/src/main/java/com/ning/sonic/EqualizerController.kt', import.meta.url), 'utf8');
const svc = readFileSync(new URL('../app/src/main/java/com/ning/sonic/PlaybackService.kt', import.meta.url), 'utf8');
const act = readFileSync(new URL('../app/src/main/java/com/ning/sonic/MainActivity.kt', import.meta.url), 'utf8');
const views = readFileSync(new URL('../app/src/main/assets/www/src/ui/views.js', import.meta.url), 'utf8');
const main = readFileSync(new URL('../app/src/main/assets/www/src/main.js', import.meta.url), 'utf8');
const manifest = readFileSync(new URL('../app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');

check('控制器持久化 enabled/preset/bands',
  kt.includes('KEY_ENABLED') && kt.includes('KEY_PRESET') && kt.includes('KEY_BANDS'));
check('手动改动 preset 变自定义', kt.includes('preset = PRESET_CUSTOM'));
check('索引越界拒绝', kt.includes('index !in deviceCenters.indices'));
check('控制权监听已注册', kt.includes('setControlStatusListener'));
check('创建失败降级 supported=false', kt.includes('supported = false'));
check('服务生成 session 并设置', svc.includes('generateAudioSessionId') && svc.includes('setAudioSessionId'));
check('session 变化重挂监听', svc.includes('onAudioSessionIdChanged'));
check('onDestroy 先释放 EQ 再释放播放器',
  svc.indexOf('eqController?.release()') < svc.indexOf('player.release()'));
check('桥方法齐全', ['eqState', 'eqSetEnabled', 'eqSetBand', 'eqApplyPreset']
  .every((m) => act.includes(`fun ${m}`)));
const statsBridge = readFileSync('app/src/main/java/com/ning/sonic/StatsBridge.kt', 'utf8');
check('诊断含 eq 字段', statsBridge.includes('.put("eq", PlaybackService.activeEqController'));
check('EQ 不走 load/不动音量（控制器无 volume/load 调用）',
  !/\.volume\s*=/.test(kt) && !kt.includes('ExoPlayer'));
check('未声明 MODIFY_AUDIO_SETTINGS（EQ-01 实测非必需）',
  !manifest.includes('MODIFY_AUDIO_SETTINGS'));
check('UI 路由 settings/eq', views.includes("case 'eq':") && views.includes("nav: 'settings/eq'"));
check('诊断页无硬编码未启用', !views.includes("row('均衡器/音效', '未启用')"));
check('滑杆 input 实时下发', main.includes('data-eq-band') || main.includes('eqBand'));
check('滑杆下发走 eqSetBand', main.includes('eqSetBand'));

/* ---- 0.19 EQ 1.0 补齐静态核对 ---- */
const playerbar = readFileSync(new URL('../app/src/main/assets/www/src/ui/playerbar.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../app/src/main/assets/www/index.html', import.meta.url), 'utf8');
check('A/B 开关只启停不改参数（setEnabled 不动 savedBands/preset）',
  /fun setEnabled[\s\S]*?enabled = on\n        persistLocked\(\)\n        applyConfigLocked\(\)/.test(kt));
check('自定义预设保存/重命名/删除', ['saveCustomPreset','renameCustomPreset','deleteCustomPreset'].every((m)=>kt.includes(`fun ${m}`)));
check('自定义预设持久化 ProfileStore', kt.includes('DeviceEqProfileStore'));
check('自定义名拒绝内置重名', kt.includes('不能与内置预设重名'));
check('恢复当前预设与恢复全部默认分开', kt.includes('fun resetCurrentPreset') && kt.includes('fun resetAll'));
check('恢复全部默认清自定义+关EQ', kt.includes('resetAllProfiles'));
check('桥方法 0.19 齐全', ['eqSavePreset','eqRenamePreset','eqDeletePreset','eqResetPreset','eqResetAll'].every((m)=>act.includes(`fun ${m}`)));
check('删除/恢复全部二次确认', main.includes("case 'eq-delete-preset'") && main.includes("case 'eq-reset-all'") && (main.match(/confirmDialog/g)||[]).length>=3);
check('大增益提示 >+6dB', views.includes('maxGainMb > 600') && views.includes('失真'));
check('播放页音效入口', indexHtml.includes('id="sheetEq"') && playerbar.includes('sheetEq') && main.includes("case 'open-eq'"));
check('状态读原生 eqState', views.includes('bridge.eqState()') && playerbar.includes('eqState'));

/* ---- 0.20 N1-N5（Claude 再审 0.19） ---- */
check('N1 同名覆盖前 confirmDialog 且取消返回',
  main.includes('覆盖预设') && /existing\.some[\s\S]*?confirmDialog[\s\S]*?if \(!ok\) return;/.test(main));
check('N2 保存/重命名 promptDialog maxLength 20',
  (main.match(/maxLength: 20/g) || []).length >= 2);
check('N3 名称长度 codePointCount（emoji 计1）',
  (kt.match(/codePointCount\(0, (?:new)?[Nn]ame\.length\) > 20/g) || []).length >= 2
  && '🎵'.length === 2 && [...'🎵'].length === 1);
check('N4 删除/恢复当前预设读 error',
  /eqDeletePreset[\s\S]*?st\.error \|\| '已删除预设'/.test(main)
  && /eqResetPreset[\s\S]*?st\.error \|\| '已恢复当前预设初始值'/.test(main));
check('N5 无原生桥音效文案仅App内可用',
  playerbar.includes('音效 · 仅 App 内可用'));

console.log(`\ntest-eq: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);

/* ---- 0.26 设备独立 EQ 静态核对 ---- */
{
  const kt = (f) => readFileSync(new URL(`../app/src/main/java/com/ning/sonic/${f}`, import.meta.url), 'utf8');
  const main = kt('MainActivity.kt'), store = kt('DeviceEqProfileStore.kt'), resolver = kt('OutputDeviceResolver.kt');
  check('P0-1 已移除 getAudioDeviceInfo 调用', !main.includes('.audioDeviceInfo'));
  check('P0-2 API33+ 预计路由', resolver.includes('SDK_INT < 33') && resolver.includes('getAudioDevicesForAttributes'));
  check('P0-3 ProfileStore 单例唯一写入', store.includes('object') === false && store.includes('@Volatile private var instance'));
  check('迁移复制五类', store.includes('BASE_KEYS') && store.includes('legacy.copyProfile()'));
  check('备份匿名槽位', store.includes('bt_profile_'));
  check('BLE 不稳定降级', resolver.includes('isBle') && resolver.includes('true, cls'));
}
