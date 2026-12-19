// Sonic 0.16 单测：音质档位映射与降档逻辑（core/quality.js 真实模块）。
import {
  QUALITY_TIERS, normalizeTier, tierLabel, baseCap, effectiveCap,
  maxDowngradeRetries, pluginQuality, lxQuality,
} from '../app/src/main/assets/www/src/core/quality.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  cond ? pass++ : fail++;
};

check('三档齐全', QUALITY_TIERS.map((t) => t.id).join() === 'lossless,high,standard');
check('非法档位回落无损', normalizeTier('ultra') === 'lossless' && normalizeTier(undefined) === 'lossless');
check('档位标签', tierLabel('high') === '高品质');

/* 内置源起始 cap：QQ FLAC/320/192/128，网易云 无损/320/128，
 * 波点 320/192/128（无无损），酷我 128/96 */
check('QQ 起始档', baseCap('qqmusic', 'lossless') === 0
  && baseCap('qqmusic', 'high') === 1 && baseCap('qqmusic', 'standard') === 3);
check('网易云起始档', baseCap('netease', 'lossless') === 0
  && baseCap('netease', 'high') === 1 && baseCap('netease', 'standard') === 2);
check('波点FLAC梯队', baseCap('bodian', 'lossless') === 0
  && baseCap('bodian', 'high') === 1 && baseCap('bodian', 'standard') === 3);
check('酷我起始档', baseCap('kuwo', 'lossless') === 0
  && baseCap('kuwo', 'standard') === 1);
check('未知源不干预', baseCap('audius', 'standard') === 0 && baseCap('plugin:x', 'high') === 0);

/* effectiveCap = 起始档 + 降档重试 */
check('effectiveCap 叠加重试', effectiveCap('qqmusic', 'high', 1) === 2
  && effectiveCap('netease', 'standard', 0) === 2
  && effectiveCap('qqmusic', 'lossless', 2) === 2);

/* 降档重试上限：已在最低档不再重试 */
check('QQ 无损可降3档', maxDowngradeRetries('qqmusic', 'lossless') === 3);
check('QQ 标准不再降', maxDowngradeRetries('qqmusic', 'standard') === 0);
check('网易云高品质可降1档', maxDowngradeRetries('netease', 'high') === 1);
check('波点标准不再降', maxDowngradeRetries('bodian', 'standard') === 0);
check('酷我无损可降1档', maxDowngradeRetries('kuwo', 'lossless') === 1);
check('未知源不降档重试', maxDowngradeRetries('audius', 'lossless') === 0);

/* MusicFree 插件 quality 映射 + 重试退档封底 */
check('插件档位映射（封顶 standard，预置插件兼容）', pluginQuality('lossless') === 'standard'
  && pluginQuality('high') === 'standard' && pluginQuality('standard') === 'standard');
check('插件重试退档', pluginQuality('lossless', 1) === 'low'
  && pluginQuality('standard', 5) === 'low');

/* LX：声明档内不超上限取最高；全高于上限取最低；重试退档；未声明默认 128k */
const declared = ['128k', '320k', 'flac', 'flac24bit'];
check('LX 无损取最高声明', lxQuality(declared, 'lossless') === 'flac24bit');
check('LX 高品质封顶320k', lxQuality(declared, 'high') === '320k');
check('LX 标准封顶128k', lxQuality(declared, 'standard') === '128k');
check('LX 声明缺档向下取', lxQuality(['128k', 'flac'], 'high') === '128k');
check('LX 全高于上限取最低', lxQuality(['flac', 'flac24bit'], 'standard') === 'flac');
check('LX 重试退一档', lxQuality(declared, 'lossless', 1) === 'flac'
  && lxQuality(declared, 'standard', 3) === '128k');
check('LX 未声明默认128k', lxQuality([], 'lossless') === '128k'
  && lxQuality(undefined, 'high') === '128k');

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
