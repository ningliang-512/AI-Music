package com.ning.sonic

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import java.security.MessageDigest

/** 0.26 输出设备解析：API33+ 预计路由自动切换；26–32 无可靠路由，仅手动（P0-2）。 */
object OutputDeviceResolver {
    data class Resolved(val key: String, val label: String, val confidence: String, val unstable: Boolean, val type: String, val name: String)

    fun classify(type: Int): String = when (type) {
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, 24 /*TYPE_BUILTIN_SPEAKER_SAFE API30*/ -> "speaker"
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET -> "wired"
        AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_ACCESSORY -> "usb"
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER -> "bluetooth"
        else -> "unknown"
    }
    private fun isBle(type: Int) = type == AudioDeviceInfo.TYPE_BLE_HEADSET || type == AudioDeviceInfo.TYPE_BLE_SPEAKER

    fun resolveDevice(d: AudioDeviceInfo?): Resolved {
        if (d == null) return Resolved("unknown", "其他设备", "unknown", false, "unknown", "")
        val cls = classify(d.type); val name = d.productName?.toString()?.trim() ?: ""
        if (cls != "bluetooth") return Resolved(cls, DeviceEqProfileStore.labelFor(cls), "expected", false, cls, name)
        // BLE 随机地址会漂移：不以地址建档，降级名称/通用并标不稳定（P1-5）
        if (isBle(d.type)) {
            return if (name.isNotEmpty()) Resolved("bluetooth:name:${name.lowercase()}", name, "expected", true, cls, name)
            else Resolved("bluetooth", "蓝牙通用", "expected", true, cls, name)
        }
        val addr = if (Build.VERSION.SDK_INT >= 28) runCatching { d.address }.getOrNull() else null
        if (!addr.isNullOrBlank() && addr != "00:00:00:00:00:00") {
            val digest = MessageDigest.getInstance("SHA-256").digest("sonic-eq:$addr".toByteArray())
                .joinToString("") { "%02x".format(it) }.take(16)
            return Resolved("bluetooth:$digest", name.ifEmpty { "蓝牙设备" }, "expected", false, cls, name)
        }
        if (name.isNotEmpty()) return Resolved("bluetooth:name:${name.lowercase()}", name, "expected", false, cls, name)
        return Resolved("bluetooth", "蓝牙通用", "expected", false, cls, name)
    }

    /** API33+ 预计路由；低版本返回 null 表示不自动切换。 */
    fun expectedRoute(context: Context): Resolved? {
        if (Build.VERSION.SDK_INT < 33) return null
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return null
        val attrs = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build()
        val devices = runCatching { am.getAudioDevicesForAttributes(attrs) }.getOrNull() ?: return null
        return resolveDevice(devices.firstOrNull { it.isSink } ?: devices.firstOrNull())
    }
    /** 诊断推断（不作自动切换依据）：按已连接输出优先级。 */
    fun inferred(context: Context): Resolved {
        expectedRoute(context)?.let { return it }
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            ?: return Resolved("unknown", "其他设备", "unknown", false, "unknown", "")
        val outs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
        val order = listOf("bluetooth", "wired", "usb", "speaker")
        val pick = order.firstNotNullOfOrNull { c -> outs.firstOrNull { classify(it.type) == c } } ?: outs.firstOrNull()
        return resolveDevice(pick).copy(confidence = "inferred")
    }
}
