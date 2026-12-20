# Sonic Node 单测

纯 Node 运行（无需 Android 环境），在工程根目录执行：

```bash
node test/test-security.mjs   # 0.13 安全回归：密码不注入/域名白名单/内网阻断/降级/凭证外发
node test/test-lx.mjs         # LX 协议兼容层：握手/取链/歌词/扫描拒绝（自测源 lx-test-source.js）
node test/test-rank.mjs       # 搜索排序：原唱优先/多源折叠
node test/test-fallback.mjs   # 多源自动切换：会员拦截换免费源、翻唱不冒充
node test/test-hardening.mjs  # 0.15：播放地址不落盘/队列恢复/取链取消/插件 schema/并发上限
node test/test-quality.mjs    # 0.16：音质档位映射/降档上限/插件与 LX 档位
node test/test-backup.mjs     # 0.22：备份白名单/敏感自检/导入校验/合并覆盖
node test/test-review171.mjs  # 0.17.1：外链无桥/DOM XSS 转义/pending 硬限/运行时淘汰等审查落地
node test/test-recommendation.mjs # 0.29：本地每日推荐/相似歌曲（降级/已听过滤/折叠/缓存清洗/标签）
```

说明：

- `test-lx.mjs` 与 `test-security.mjs` 用 vm 沙箱跑真实
  `app/src/main/assets/plugin-sandbox/prelude.js`；其中网络守卫与静态扫描
  的规则是与 Kotlin 侧（PluginNetGuard.kt / PluginStore.kt）对齐的复刻，
  Kotlin 侧行为以真机验收为准，改规则时两边同步。
- `lx-test-source.js` 是自写的无害 LX 自测源（公开音频 + 构造歌词），
  不预置进正式包，仅供测试与真机导入验证。
- 全部用例通过时退出码为 0；任一失败退出码为 1 并打印 FAIL 行。

- `PLUGIN_MANUAL_TESTS.md`：插件系统手工测试清单 19 条（豆包草稿，Muse 2026-12-19 对照 0.16.1 收编，含收编修正节）。
