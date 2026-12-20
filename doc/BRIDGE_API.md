# Aoi 桥接契约（0.40.0）

> 0.40 实现位置：本地曲库 LocalMediaBridge、更新 UpdateBridge、统计诊断 StatsBridge，SonicBridge 仅分发，桥面不变。


主 WebView 桥 `window.SonicNative`（MainActivity.SonicBridge）+ 插件沙箱桥 `PluginHost`。
同步返回值 + 异步事件回调（`__sonicNativeEvent`/`__sonicNativeCommand`/`__sonicUpdateEvent`）。
错误以结构化 JSON 或异常消息返回 JS；凭证类方法只回状态不回明文（customTokenGet 仅供原生内部路径，UI 不回显）。

## SonicNative（86 方法）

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
