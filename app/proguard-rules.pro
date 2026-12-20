# Aoi 0.35.0 R8：release 开混淆+资源压缩。
# WebView 桥接方法被 JS 按名调用（window.SonicNative.*），必须保留类与方法名。
-keep class com.ning.sonic.MainActivity$SonicBridge { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
# Media3 / ZXing / AndroidX 自带 consumer rules；此处只兜底枚举与签名
-keepattributes Signature, *Annotation*, EnclosingMethod, InnerClasses
-keepclassmembers enum * {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
