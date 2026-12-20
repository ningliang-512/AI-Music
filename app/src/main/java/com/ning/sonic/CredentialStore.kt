package com.ning.sonic

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 音源登录凭证的加密存储。
 *
 * Android Keystore 生成 AES-256-GCM 密钥（密钥材料不出 Keystore），
 * Cookie JSON 加密后以 Base64 存 SharedPreferences（iv 与密文分开存）。
 * 明文只在内存短暂存在：不写日志、不进 WebView localStorage、不经 JS 桥回传。
 * 自实现而非 EncryptedSharedPreferences：少一个依赖，且该库已进入维护尾声。
 */
object CredentialStore {

    private const val PREFS = "sonic_credentials"
    private const val KEY_ALIAS = "sonic_credential_key"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"

    // 解密结果内存缓存，避免 isReady() 高频调用时反复解密
    @Volatile private var cache: MutableMap<String, MutableMap<String, String>>? = null

    private fun secretKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }

    @Synchronized
    private fun loadAll(context: Context): MutableMap<String, MutableMap<String, String>> {
        cache?.let { return it }
        val result = mutableMapOf<String, MutableMap<String, String>>()
        try {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val ivB64 = prefs.getString("iv", null)
            val dataB64 = prefs.getString("data", null)
            if (ivB64 != null && dataB64 != null) {
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(
                    Cipher.DECRYPT_MODE, secretKey(),
                    GCMParameterSpec(128, Base64.decode(ivB64, Base64.NO_WRAP))
                )
                val plain = cipher.doFinal(Base64.decode(dataB64, Base64.NO_WRAP))
                val root = JSONObject(String(plain, Charsets.UTF_8))
                for (source in root.keys()) {
                    val obj = root.optJSONObject(source) ?: continue
                    val map = mutableMapOf<String, String>()
                    for (k in obj.keys()) map[k] = obj.optString(k)
                    result[source] = map
                }
            }
        } catch (e: Exception) {
            // 密钥失效/数据损坏时按未登录处理，不崩溃、不打印任何凭证内容
            result.clear()
        }
        cache = result
        return result
    }

    @Synchronized
    private fun persist(context: Context) {
        val all = cache ?: return
        val root = JSONObject()
        for ((source, map) in all) {
            val obj = JSONObject()
            for ((k, v) in map) obj.put(k, v)
            root.put(source, obj)
        }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val encrypted = cipher.doFinal(root.toString().toByteArray(Charsets.UTF_8))
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .putString("data", Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .apply()
    }

    /** 保存某音源的 Cookie 键值（覆盖旧值）。 */
    @Synchronized
    fun saveCookies(context: Context, source: String, cookies: Map<String, String>) {
        loadAll(context)[source] = cookies.toMutableMap()
        persist(context)
    }

    /** 读取某音源 Cookie；未登录返回空 Map。返回值仅供原生请求层使用。 */
    fun cookies(context: Context, source: String): Map<String, String> =
        loadAll(context)[source]?.toMap() ?: emptyMap()

    // 0.34.1 自定义/平台音源令牌：与登录 Cookie 同一加密存储，键加前缀隔离。
    // 明文只在内存短暂存在；JS 桥取用时回传拼请求头，不落 WebView 存储。
    private fun tokenKey(id: String) = "customtoken:$id"

    @Synchronized
    fun saveToken(context: Context, id: String, token: String): Boolean {
        if (id.isBlank() || token.isBlank()) return false
        return try {
            loadAll(context)[tokenKey(id)] = mutableMapOf("token" to token)
            persist(context)
            true
        } catch (e: Exception) {
            false
        }
    }

    fun token(context: Context, id: String): String =
        loadAll(context)[tokenKey(id)]?.get("token") ?: ""

    fun hasToken(context: Context, id: String): Boolean = token(context, id).isNotEmpty()

    @Synchronized
    fun clearToken(context: Context, id: String): Boolean {
        loadAll(context).remove(tokenKey(id))
        persist(context)
        return true
    }

    /** 退出登录：清掉该音源全部凭证。 */
    @Synchronized
    fun clear(context: Context, source: String) {
        loadAll(context).remove(source)
        persist(context)
    }
}
