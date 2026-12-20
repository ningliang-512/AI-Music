package com.ning.sonic
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetAddress
import java.net.UnknownHostException
class GuardedDnsTest {
    private fun dns(allow: Boolean, vararg ips: String) = GuardedDns({ allow }) {
        ips.map { ip -> InetAddress.getByName(ip) }
    }
    @Test fun publicPasses() {
        val r = dns(false, "8.8.8.8", "1.1.1.1").lookup("example.com")
        assertEquals(2, r.size)
    }
    @Test fun privateBlocked() {
        try { dns(false, "192.168.1.1").lookup("evil.example.com"); fail("应拦截") }
        catch (e: UnknownHostException) { }
    }
    @Test fun mixedBlocked() {
        try { dns(false, "8.8.8.8", "10.0.0.1").lookup("evil.example.com"); fail("应拦截") }
        catch (e: UnknownHostException) { }
    }
    @Test fun rebindingSecondAnswerBlocked() {
        // 同一域名第二次解析变内网：每次 lookup 独立检查，连接只用本次结果
        var n = 0
        val d = GuardedDns({ false }) {
            n++; listOf(InetAddress.getByName(if (n == 1) "8.8.8.8" else "127.0.0.1"))
        }
        d.lookup("rebind.example.com")
        try { d.lookup("rebind.example.com"); fail("应拦截") }
        catch (e: UnknownHostException) { }
    }
    @Test fun allowPrivatePasses() {
        val r = dns(true, "192.168.1.5").lookup("nas.local")
        assertEquals(1, r.size)
    }
    @Test fun localhostBlocked() {
        try { dns(false, "127.0.0.1").lookup("localhost"); fail("应拦截") }
        catch (e: UnknownHostException) { }
    }
    @Test fun literalCheck() {
        try { PluginNetGuard.checkLiteralHost("127.0.0.1"); fail("应拦截") }
        catch (e: PluginNetGuard.BlockedException) { }
        try { PluginNetGuard.checkLiteralHost("[::1]"); fail("应拦截") }
        catch (e: PluginNetGuard.BlockedException) { }
        PluginNetGuard.checkLiteralHost("8.8.8.8")
        PluginNetGuard.checkLiteralHost("cdn.example.com") // 域名不在此解析
    }
}
