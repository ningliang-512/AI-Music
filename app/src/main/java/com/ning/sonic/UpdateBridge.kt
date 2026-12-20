package com.ning.sonic

/** 应用内更新桥接实现（0.40 从 MainActivity 抽出，行为不变）。 */
class UpdateBridge(private val activity: MainActivity) {
    fun check(manual: Boolean) { UpdateManager.check(activity, manual) }

    fun download() { UpdateManager.download(activity) }

    fun install(): String = UpdateManager.install(activity)

    fun skip(version: String) { UpdateManager.skip(activity, version) }

    fun state(): String = UpdateManager.stateJson().toString()

    fun openRelease() { activity.runOnUiThread { UpdateManager.openRelease(activity) } }
}
