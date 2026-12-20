package com.ning.sonic
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetAddress
class PluginNetGuardTest {
    private fun priv(ip: String) = PluginNetGuard.isPrivateAddress(InetAddress.getByName(ip))
    @Test fun ipv4Private() {
        listOf("127.0.0.1","10.0.0.5","172.16.1.1","172.31.255.1","192.168.1.1",
            "169.254.1.1","100.64.0.1","100.127.0.1","0.0.0.0","192.0.0.1",
            "198.18.0.1","240.0.0.1","255.255.255.255").forEach {
            assertTrue(it, priv(it)) }
    }
    @Test fun ipv4Public() {
        listOf("8.8.8.8","1.1.1.1","172.32.0.1","100.128.0.1","192.169.0.1",
            "223.5.5.5").forEach { assertFalse(it, priv(it)) }
    }
    @Test fun ipv6() {
        assertTrue(priv("::1")); assertTrue(priv("fe80::1"))
        assertTrue(priv("fc00::1")); assertTrue(priv("fd12::1"))
        assertFalse(priv("2606:4700:4700::1111"))
    }
    @Test fun checkPublicHostLiteral() {
        try { PluginNetGuard.checkPublicHost("127.0.0.1"); fail("应拦截") }
        catch (e: PluginNetGuard.BlockedException) { }
        try { PluginNetGuard.checkPublicHost("localhost"); fail("应拦截") }
        catch (e: PluginNetGuard.BlockedException) { }
        PluginNetGuard.checkPublicHost("8.8.8.8")
    }
    @Test fun endpointAndDowngrade() {
        val u = java.net.URL("https://cdn.example.com/a.mp3")
        assertTrue(PluginNetGuard.endpointAllowed(u, listOf("example.com")))
        assertFalse(PluginNetGuard.endpointAllowed(u, listOf("other.com")))
        assertTrue(PluginNetGuard.isDowngrade(
            java.net.URL("https://a.com/"), java.net.URL("http://a.com/")))
    }
}
