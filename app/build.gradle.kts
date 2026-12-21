plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.ning.sonic"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.ning.sonic"
        // minSdk 26：Media3 与 WebViewAssetLoader 的舒适下限；ning 的 Find X9 Pro 远高于此。
        minSdk = 26
        targetSdk = 35
        versionCode = 64
        versionName = "0.48.0"
    }

    buildFeatures {
        // 0.13：WebView 调试开关由 BuildConfig.DEBUG 控制，需要生成 BuildConfig
        buildConfig = true
    }

    signingConfigs {
        // 0.25：Release 必须用长期签名（debug.keystore），配置读 gitignore 的 keystore.properties；
        // 缺失时 release 构建直接失败，禁止静默换签名导致覆盖安装丢数据。
        create("release") {
            val propsFile = rootProject.file("keystore.properties")
            val wantRelease = gradle.startParameter.taskNames.any { it.contains("Release") }
            if (propsFile.exists()) {
                val props = propsFile.readLines().mapNotNull {
                    val i = it.indexOf('='); if (i > 0) it.substring(0, i).trim() to it.substring(i + 1).trim() else null
                }.toMap()
                storeFile = file(props.getValue("storeFile"))
                storePassword = props.getValue("storePassword")
                keyAlias = props.getValue("keyAlias")
                keyPassword = props.getValue("keyPassword")
            } else if (wantRelease) {
                throw GradleException("keystore.properties 缺失：Release 构建需要长期签名配置（不入库，见 docs）")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    lint {
        // Media3 1.5.1 已锁定，UnstableApi 使用面在 PlaybackService/MainActivity/
        // LoudnessProcessor 且已加 @file:OptIn；当前 Lint 不识别 Kotlin OptIn，
        // 只禁用这一项检查，其余 Lint 规则全部保持生效（CI 门禁）。
        disable += "UnsafeOptInUsageError"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.media3:media3-exoplayer:1.5.1")
    implementation("androidx.media3:media3-exoplayer-hls:1.5.1")
    implementation("androidx.media3:media3-session:1.5.1")
    // 0.24 波点扫码登录二维码生成（Apache-2.0，仅 core 编码）
    implementation("com.google.zxing:core:3.5.3")
    // 0.42 TOCTOU 根治：自定义 Dns 固定已检查 IP（Apache-2.0）
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
}
