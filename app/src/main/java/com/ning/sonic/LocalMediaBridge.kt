package com.ning.sonic

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import org.json.JSONObject

/** 本地曲库桥接实现（0.40 从 MainActivity 抽出，行为不变）。 */
class LocalMediaBridge(private val activity: MainActivity) {

    private fun localMediaPermissionName(): String =
        if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO
        else Manifest.permission.READ_EXTERNAL_STORAGE

    fun status(): String {
        val granted = activity.checkSelfPermission(localMediaPermissionName()) ==
            PackageManager.PERMISSION_GRANTED
        return JSONObject()
            .put("permission", if (granted) "granted" else "denied")
            .toString()
    }

    fun requestPermission() {
        activity.runOnUiThread {
            activity.requestPermissions(
                arrayOf(localMediaPermissionName()), REQ_LOCAL_MEDIA
            )
        }
    }

    /** 扫描 MediaStore 音乐：{ok,tracks:[{id,title,artist,album,duration,uri}]} */
    fun scan(): String {
        if (activity.checkSelfPermission(localMediaPermissionName()) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return JSONObject().put("ok", false)
                .put("error", "未授予音乐读取权限").toString()
        }
        val tracks = org.json.JSONArray()
        val projection = arrayOf(
            android.provider.MediaStore.Audio.Media._ID,
            android.provider.MediaStore.Audio.Media.TITLE,
            android.provider.MediaStore.Audio.Media.ARTIST,
            android.provider.MediaStore.Audio.Media.ALBUM,
            android.provider.MediaStore.Audio.Media.DURATION
        )
        activity.contentResolver.query(
            android.provider.MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
            projection,
            "${android.provider.MediaStore.Audio.Media.IS_MUSIC} != 0 AND " +
                "${android.provider.MediaStore.Audio.Media.DURATION} > 10000",
            null,
            "${android.provider.MediaStore.Audio.Media.TITLE} COLLATE NOCASE ASC"
        )?.use { cursor ->
            val idCol = cursor.getColumnIndexOrThrow(projection[0])
            val titleCol = cursor.getColumnIndexOrThrow(projection[1])
            val artistCol = cursor.getColumnIndexOrThrow(projection[2])
            val albumCol = cursor.getColumnIndexOrThrow(projection[3])
            val durationCol = cursor.getColumnIndexOrThrow(projection[4])
            while (cursor.moveToNext() && tracks.length() < 3000) {
                val id = cursor.getLong(idCol)
                tracks.put(
                    JSONObject()
                        .put("id", id.toString())
                        .put("title", cursor.getString(titleCol) ?: "未知曲目")
                        .put("artist", cursor.getString(artistCol) ?: "")
                        .put("album", cursor.getString(albumCol) ?: "")
                        .put("duration", (cursor.getLong(durationCol) / 1000).toInt())
                        .put(
                            "uri",
                            "content://media/external/audio/media/$id"
                        )
                )
            }
        }
        Log.i("Sonic", "local media scan: ${tracks.length()} tracks")
        return JSONObject().put("ok", true).put("tracks", tracks).toString()
    }
    companion object { const val REQ_LOCAL_MEDIA = 1004 }
}
