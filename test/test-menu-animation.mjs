// 0.48.1 长按菜单动画同步静态契约测试
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
const root = new URL('../', import.meta.url);
const rd = (p) => readFileSync(new URL(p, root), 'utf8');
const css = rd('app/src/main/assets/www/src/styles.css');
const ges = rd('app/src/main/assets/www/src/ui/gestures.js');
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
ok(css.includes('transition: opacity 0.28s var(--ease)'), 'scrim 280ms same curve');
ok(css.includes('transition: transform 0.28s var(--ease)'), 'menu 280ms same curve');
ok(css.includes('will-change: transform; transform-origin: bottom center'), 'will-change/origin');
ok(!css.includes('transition: opacity 0.2s'), 'old scrim timing gone');
ok((ges.match(/el\.remove\(\), 300\)/g) || []).length === 2, 'close delay >= animation (menu+queue)');
ok((ges.match(/requestAnimationFrame\(\(\) => requestAnimationFrame/g) || []).length === 2, 'double rAF entry');
ok(css.includes('.sm-label { flex: none; white-space: nowrap; }'), 'label nowrap');
ok(/\.sm-sub \{[^}]*text-overflow: ellipsis/.test(css), 'sub ellipsis');
ok(/\.sm-item \{[^}]*min-height: 52px/.test(css), 'uniform row height');
ok((ges.match(/sm-label/g) || []).length === 10, 'all labels wrapped');
console.log(`test-menu-animation: ${n} assertions passed`);
