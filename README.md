# AI-Music (Sonic)

安卓多音源音乐播放器：Kotlin 原生壳 + WebView UI + Media3 原生播放，
手机独立运行，不依赖电脑代理。当前版本 0.30.1。

## 功能

- 内置音源：QQ 音乐 / 网易云 / 波点 / 酷我（应用内登录，凭证 Android Keystore AES-GCM 加密存储）
- MusicFree / LX 插件兼容层：隔离沙箱、导入静态扫描、SHA-256 哈希固定、域名白名单、内网阻断
- 聚合搜索与原唱优先排序、播不了自动换源、会员/付费/试听徽章
- 逐字歌词（网易云 yrc / 波点 lrcx）、双语副行、歌词字号与偏移
- 系统 Equalizer 均衡器（内置+自定义预设）、音质三档、音频诊断
- 睡眠定时、播放倍速、备份恢复（白名单导出，凭证不进备份）、播放统计、历史单删
- 音源健康统计、歌单导入导出/批量操作、队列存为歌单
- 本地每日推荐 + 相似歌曲：按本机听歌统计/收藏/历史在本机生成（聚合搜索候选、标注理由），不接入平台账号推荐接口，可在设置关闭
- 本地 MediaStore 曲库、后台/锁屏/通知栏播放

## 构建

需要 JDK 21 与 Android SDK（compileSdk 35，minSdk 26）。

```bash
./gradlew assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
```

Node 单测在 `test/`，见 `test/README.md`。

## 声明

- 本项目仅供学习交流，只播放用户账号权益内的内容，不提供任何绕过会员/付费的手段；
  无权益的付费曲会被拦截，试听不会冒充完整曲。
- 各音乐平台的接口与商标归其权利方所有；使用本项目产生的账号与版权风险由使用者自行承担。
- 预置插件来自 maotoumao/MusicFreePlugins（固定 commit，哈希固定），按 GPL-3.0 分发，见 NOTICE。

## 许可

本项目自有代码以 MIT 许可发布，见 LICENSE。第三方组件见 NOTICE。
