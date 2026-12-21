# Aoi 桥接契约（0.46.0）

> 0.40 实现位置：本地曲库 LocalMediaBridge、更新 UpdateBridge、统计诊断 StatsBridge，SonicBridge 仅分发，桥面不变。


主 WebView 桥 `window.SonicNative`（MainActivity.SonicBridge）+ 插件沙箱桥 `PluginHost`。
同步返回值 + 异步事件回调（`__sonicNativeEvent`/`__sonicNativeCommand`/`__sonicUpdateEvent`）。
错误以结构化 JSON 或异常消息返回 JS；凭证类方法只回状态不回明文（customTokenGet 仅供原生内部路径，UI 不回显）。

## SonicNative（88 方法）

| 方法 | 参数 | 返回 |
|---|---|---|
| isNative | - | Boolean |
| platform | - | String |
| vibrate | ms: Int | Unit |
| onFirstContentReady | - | Unit |
| isReducedMotion | - | Boolean |
| isSystemDark | - | Boolean |
| setTheme | dark: Boolean | Unit |
| setThemeMode | mode: String (light/dark/system) | Unit |
| load | json: String | Unit |
| queueCommand | json: String | String |
| queueState | - | String |
| play | - | Unit |
| pause | - | Unit |
| seekTo | positionMs: Long | Unit |
| loudnessState | - | String |
| loudnessSetEnabled | enabled: Boolean | String |
| loudnessSetStrength | strength: String | String |
| loudnessClearCache | - | String |
| setVolume | volume: Double | Unit |
| sleepSet | json: String | String |
| sleepState | - | String |
| sleepCancel | - | String |
| sleepExtend | minutes: Int | String |
| sleepClearLatch | - | Unit |
| volumeState | - | String |
| setSpeed | rate: Double | String |
| speedState | - | String |
| stop | - | Unit |
| customTokenSet | id: String, token: String | Boolean |
| customTokenGet | id: String | String |
| customTokenHas | id: String | Boolean |
| customTokenClear | id: String | Boolean |
| qqLogin | - | Unit |
| qqLogout | - | Unit |
| qqStatus | - | String |
| neteaseLogin | - | Unit |
| neteaseLogout | - | Unit |
| neteaseStatus | - | String |
| bodianLogin | - | Unit |
| bodianLogout | - | Unit |
| bodianStatus | - | String |
| localMediaStatus | - | String |
| requestLocalMediaPermission | - | Unit |
| localMediaScan | - | String |
| pluginList | - | String |
| pluginScanImport | json: String | String |
| openOutchain | url: String | Boolean |
| pluginImportUrl | url: String | Unit |
| pluginConfirmInstall | pendingId: String | String |
| pluginSetEnabled | id: String, enabled: Boolean | String |
| pluginRemove | id: String | String |
| pluginSetAllowPrivate | id: String, allow: Boolean | String |
| eqState | - | String |
| eqSetEnabled | enabled: Boolean | String |
| eqSetBand | index: Int, levelMb: Int | String |
| eqApplyPreset | name: String | String |
| eqSavePreset | name: String | String |
| eqRenamePreset | oldName: String, newName: String | String |
| eqDeletePreset | name: String | String |
| eqResetPreset | - | String |
| eqResetAll | - | String |
| eqSetEditingProfile | key: String | String |
| eqSetActiveProfile | key: String | String |
| backupEqExport | - | String |
| backupEqRestore | json: String, merge: Boolean | String |
| backupPluginsExport | includeScripts: Boolean | String |
| backupPluginsImport | json: String, overwrite: Boolean | String |
| backupExportFile | content: String, fileName: String | Boolean |
| backupImportFile | - | Boolean |
| statsBegin | json: String | String |
| statsUpdateTrack | json: String | String |
| statsQuery | - | String |
| statsReportQuery | startMs: Long, endMs: Long | String |
| statsDeleteTrack | trackKey: String | String |
| statsDeleteAll | - | String |
| statsRestore | idsJson: String | String |
| audioDiagnostics | - | String |
| updateCheck | manual: Boolean | Unit |
| updateDownload | - | Unit |
| updateInstall | - | String |
| updateSkip | version: String | Unit |
| updateState | - | String |
| updateOpenRelease | - | Unit |
| crashLogState | - | String |
| crashLogSetEnabled | enabled: Boolean | Unit |
| crashLogText | - | String |
| crashLogClear | - | Unit |
| getState | - | String |

## PluginHost（4 方法）

| 方法 | 参数 | 返回 |
|---|---|---|
| result | callId: String, ok: Boolean, payload: String | Unit |
| log | level: String, message: String | Unit |
| crypto | op: String, key: String, message: String | String |
| httpRequest | requestId: String, reqJson: String | Unit |

## 无生产调用候选（人工核对结论，0.39）
- crypto / httpRequest：PluginHost 方法，沙箱 prelude 调用，勿删。
- eqSetActiveProfile / speedState / volumeState / updateState / stop / platform：
  前端无调用点，但为公开桥面（状态查询/停止语义），保留不删，抽 MainActivity 时再评估。

## 命令式队列协议（0.46.0）

位置权威在 PlaybackService（NativeQueue），JS 只发增量命令、按回传状态渲染，
不整份快照提交。`queueCommand(json)` 命令：`replace`（entries/index/repeat/
shuffle/tier/force；只用于点播新列表 force=true 与启动无播放恢复，非 force
且原生正在播且条目表不同时拒绝并回 `adopted=true`+原生 state，JS 对齐采纳）、
`enqueue`（entry/next）、`remove`（entryId，回 wasCurrent）、`move`
（entryId/toIndex）、`setCurrent`（entryId）、`replaceEntry`（entryId/entry，
换源保留 entryId）、`setMode`（repeat/shuffle/tier）、`clear`、
`next`/`prev`（auto）、`state`。条目载荷只含
entryId/trackId/source/sourceId/mediaMid/title/artist/album/artwork/
duration/access，不含播放 URL/headers/凭证。返回
`{supported,accepted,adopted,wasCurrent,reason,state}`，state 含
revision/index/repeat/shuffle/tier/hasItem/playing/mediaId/position/
duration/lastError/lastDegradation，replace/state 时含 entries 全表。
`queueState()` 返回同一 state（含 entries）。`getState()` 亦含 `queue`。

原生事件经 `__sonicNativeCommand(object)` 回 JS：`nativeTransition`
（phase loading/loaded/playing）、`nativeReplay`、`nativeRestart`、
`nativeStopped`（reason end-of-queue/unsupported-only/resolve-failed）、
`delegateUnsupported`（插件/LX/本地等源委托 JS 取链）、`delegateFailure`
（code/message/exhaustedAltDowngrade，JS 跨源 fallback）。ENDED 与通知栏
上一首/下一首由 Service 自行规划执行（四内置源 NativeResolver 取链）；
Activity 不存在时不支持源跳过或停，原生无跨源 fallback（降级记
lastDegradation）。旧字符串命令 next/prev/sleepStopped/sleepCancelled
仅作队列未同步兜底。
