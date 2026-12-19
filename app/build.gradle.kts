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
        versionCode = 32
        versionName = "0.24.0"
    }

    buildFeatures {
        // 0.13：WebView 调试开关由 BuildConfig.DEBUG 控制，需要生成 BuildConfig
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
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
}
