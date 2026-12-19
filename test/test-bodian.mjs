// Sonic 0.24 单测：波点扫码登录静态核对（原生代码路径/凭证边界/音质梯队）。
// Kotlin 行为以真机验收为准；这里防回归：凭证不进 JS/日志、匿名登录请求、
// 身份一致性校验、FLAC 梯队与 quality.js 对齐。
import { readFileSync } from 'node:fs';
import { baseCap, maxDowngradeRetries } from '../app/src/main/assets/www/src/core/quality.js';

let pass = 0, fail = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`);
  cond ? pass++ : fail++;
};
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const src = read('app/src/main/java/com/ning/sonic/BodianSource.kt');
const login = read('app/src/main/java/com/ning/sonic/BodianLoginActivity.kt');
const main = read('app/src/main/java/com/ning/sonic/MainActivity.kt');
const views = read('app/src/main/assets/www/src/ui/views.js');
const manifest = read('app/src/main/AndroidManifest.xml');

/* 扫码三接口齐全且匿名（不带旧会话） */
check('qrCode 接口', src.includes('/api/ucenter/login/qrCode'));
check('qrCodeStatus 接口', src.includes('/api/ucenter/login/qrCodeStatus'));
check('users/login POST 换会话', src.includes('/api/ucenter/users/login')
  && src.includes('method = "POST"') && src.includes('"authType", 10'));
check('登录请求匿名', (src.match(/anonymous = true/g) || []).length >= 3);
check('已扫未确认 11027 继续轮询', src.includes('11027') && src.includes('BODIAN_QR_SCANNED'));
check('二维码内容 URL', src.includes('bodian-oia.kuwo.cn/bodian/download.html')
  && src.includes('pageName=login_pc&pt=3&id='));

/* 凭证边界：只落 CredentialStore，状态只回昵称，日志不打 token */
check('凭证存 CredentialStore', src.includes('CredentialStore.saveCookies'));
check('statusJson 不含 token 字段', !/statusJson[\s\S]{0,300}put\("token"/.test(src));
check('日志不打凭证', !/Log\.[a-z]\([^)]*(token|uid)/i.test(src + login));
check('JS 侧无波点 token 读取', !views.includes('bodianToken'));
check('退出清凭证', main.includes('CredentialStore.clear(this@MainActivity, BodianSource.SOURCE_ID)'));

/* 身份一致性：uid 正整数且各处一致才保存 */
check('uid 格式校验', src.includes('[1-9][0-9]{0,19}'));
check('uid 一致性校验', src.includes('ids.any { it != uid }'));

/* 登录后注入：query + header，匿名不带 */
check('会话 query 注入', src.includes('sess?.get("uid")') && src.includes('sess?.get("token")'));
check('会话 header 注入', src.includes('headers["uid"]') && src.includes('headers["token"]'));

/* 音质梯队 FLAC/320/192/128 与 quality.js 对齐 */
check('原生 FLAC 档', src.includes('"flac" to "2000kflac"'));
check('quality.js 波点梯队', baseCap('bodian', 'lossless') === 0
  && baseCap('bodian', 'high') === 1 && baseCap('bodian', 'standard') === 3);
check('波点无损可降3档', maxDowngradeRetries('bodian', 'lossless') === 3);

/* UI 入口与桥 */
check('登录 Activity 注册', manifest.includes('.BodianLoginActivity'));
check('桥 bodianLogin/Logout/Status', main.includes('fun bodianLogin()')
  && main.includes('fun bodianLogout()') && main.includes('fun bodianStatus()'));
check('账号页扫码按钮', views.includes('data-act="bodian-login"')
  && views.includes('data-act="bodian-logout"'));
check('保存二维码到相册备选', login.includes('saveQrToAlbum'));
check('二维码过期自动刷新', login.includes('QR_TTL_MS') && login.includes('startQr()'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
