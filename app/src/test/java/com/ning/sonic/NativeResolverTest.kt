package com.ning.sonic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/**
 * 0.45 原生取链 parity（Kotlin 侧）：与 JS test-resolve-parity.mjs 读同一
 * fixture，断言 params/cap/url/altUrls/quality/headers/errorCode 双端一致。
 */
class NativeResolverTest {

    private fun fixture(): Map<*, *> {
        var dir: File? = File(System.getProperty("user.dir") ?: ".")
        repeat(5) {
            val f = File(dir, "test/fixtures/resolve-parity.json")
            if (f.exists()) return MiniJson.parse(f.readText()) as Map<*, *>
            dir = dir?.parentFile
        }
        fail("找不到 test/fixtures/resolve-parity.json（user.dir=${System.getProperty("user.dir")}）")
        error("unreachable")
    }

    @Suppress("UNCHECKED_CAST")
    private fun Map<*, *>.obj(key: String): Map<String, Any?> =
        (this[key] as? Map<String, Any?>) ?: emptyMap()

    @Test
    fun parityCases() {
        val fx = fixture()
        val ua = fx["ua"] as String
        val cases = fx["cases"] as List<*>
        assertTrue("fixture 应覆盖四源", cases.size >= 8)
        val sources = HashSet<String>()
        for (raw in cases) {
            val c = raw as Map<*, *>
            val name = c["name"] as String
            val source = c["source"] as String
            sources.add(source)
            val track = c.obj("track")
            val expected = c.obj("expected")
            val req = NativeResolver.Request(
                source = source,
                sourceId = track["sourceId"] as String,
                mediaMid = track["mediaMid"] as? String,
                tier = c["tier"] as String,
                retryCap = (c["retryCap"] as Double).toInt(),
            )
            assertEquals("$name cap", (expected["cap"] as Double).toInt(),
                NativeResolver.effectiveCap(source, req.tier, req.retryCap))
            // handler 返回 fixture response 的 JSON 文本（经 MiniJson 往返需序列化，
            // 这里直接用 processResponse 前的等价路径：把 response 对象转回文本）
            val responseText = toJson(c["response"])
            try {
                val r = NativeResolver.resolveWith(req, throttle = null) { _, params ->
                    assertEquals("$name params", expected.obj("params"), params)
                    responseText
                }
                assertEquals("$name 应成功", true, expected["ok"])
                assertEquals("$name url", expected["url"], r.url)
                assertEquals("$name altUrls",
                    (expected["altUrls"] as List<*>).filterIsInstance<String>(), r.altUrls)
                assertEquals("$name quality", expected["qualityLabel"], r.qualityLabel)
                assertHeaders(name, expected.obj("headers"), r.headers, ua)
            } catch (e: NativeResolver.ResolveException) {
                assertEquals("$name 应失败", false, expected["ok"])
                assertEquals("$name errorCode", expected["errorCode"], e.code)
                // 抛错路径 headers 静态派生仍与 JS 挂载一致
                assertHeaders(name, expected.obj("headers"),
                    NativeResolver.streamHeaders(source), ua)
            }
        }
        assertEquals(setOf("qqmusic", "netease", "bodian", "kuwo"), sources)
    }

    private fun assertHeaders(
        name: String,
        expected: Map<String, Any?>,
        actual: Map<String, String>,
        ua: String,
    ) {
        for ((k, v) in expected) assertEquals("$name header $k", v, actual[k])
        if (expected.isEmpty()) {
            assertTrue("$name 不应有 headers", actual.isEmpty())
        } else {
            assertEquals("$name UA", ua, actual["User-Agent"])
        }
    }

    @Test
    fun integrityCases() {
        val fx = fixture()
        for (raw in fx["integrityCases"] as List<*>) {
            val c = raw as Map<*, *>
            val r = NativeResolver.validateIntegrity(
                expectedDuration = c["expected"] as Double,
                actualDuration = c["actual"] as Double,
                access = c["access"] as? String,
                source = c["source"] as String,
                qualityLabel = c["qualityLabel"] as? String,
                bitrateKbps = (c["bitrateKbps"] as? Double)?.toInt() ?: 0,
                ended = c["ended"] == true,
            )
            assertEquals("integrity ${c["name"]}", c["status"], r.status)
            assertEquals("integrity ${c["name"]} fallback", c["shouldFallback"], r.shouldFallback)
        }
    }

    @Test
    fun downgradeAndCandidates() {
        val qq = NativeResolver.Request("qqmusic", "m", tier = "lossless")
        assertEquals(3, NativeResolver.maxDowngradeRetries("qqmusic", "lossless"))
        assertEquals(1, NativeResolver.downgrade(qq)?.retryCap)
        assertNull(NativeResolver.downgrade(qq.copy(tier = "standard")))
        assertNull(NativeResolver.downgrade(
            NativeResolver.Request("netease", "1", tier = "standard")))
        val r = NativeResolver.Result(
            url = "https://a.example.com/x.mp3",
            altUrls = listOf("https://b.example.com/x.mp3", "ftp://bad/x"),
            qualityLabel = "320k", headers = emptyMap(), cap = 0, params = emptyMap(),
        )
        assertEquals(
            listOf("https://a.example.com/x.mp3", "https://b.example.com/x.mp3"),
            r.candidates(),
        )
    }

    @Test
    fun throttleWaitsMinInterval() {
        var now = 1_000L
        val sleeps = ArrayList<Long>()
        val t = NativeResolver.Throttle(220, clock = { now }, sleeper = { ms ->
            sleeps.add(ms); now += ms
        })
        t.await("qqmusic") // 首次不等待
        now += 50
        t.await("qqmusic") // 距上次 50ms，应等 170ms
        t.await("netease") // 不同平台不等待
        assertEquals(listOf(170L), sleeps)
    }

    @Test
    fun unsupportedSourceAndBadJson() {
        try {
            NativeResolver.resolveWith(
                NativeResolver.Request("plugin:x", "1"), throttle = null,
            ) { _, _ -> "{}" }
            fail("应抛 PLATFORM_NOT_CONFIGURED")
        } catch (e: NativeResolver.ResolveException) {
            assertEquals("PLATFORM_NOT_CONFIGURED", e.code)
        }
        try {
            NativeResolver.processResponse(
                NativeResolver.Request("kuwo", "1"), "not json",
            )
            fail("应抛 PLATFORM_BAD_RESPONSE")
        } catch (e: NativeResolver.ResolveException) {
            assertEquals("PLATFORM_BAD_RESPONSE", e.code)
        }
    }

    /** fixture 对象转 JSON 文本（仅测试用，覆盖 MiniJson 解析出的类型）。 */
    private fun toJson(v: Any?): String = when (v) {
        null -> "null"
        is String -> "\"" + v.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
        is Boolean -> v.toString()
        is Double -> if (v == v.toLong().toDouble()) v.toLong().toString() else v.toString()
        is List<*> -> v.joinToString(",", "[", "]") { toJson(it) }
        is Map<*, *> -> v.entries.joinToString(",", "{", "}") {
            toJson(it.key.toString()) + ":" + toJson(it.value)
        }
        else -> toJson(v.toString())
    }
}
