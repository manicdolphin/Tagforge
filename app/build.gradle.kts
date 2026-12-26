plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.manicdolphin.tagforge"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.manicdolphin.tagforge"
        minSdk = 30
        targetSdk = 34
        versionCode = 12
        versionName = "2.1"
        // LAME (MP3 encoder) is built from source for 64-bit and 32-bit ARM phones
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
    }

    externalNativeBuild {
        cmake { path = file("src/main/cpp/CMakeLists.txt") }
    }

    // A fixed signing key so every build installs as an update over the previous one
    // (a different key would force an uninstall, which wipes the tag cache and undo history).
    signingConfigs {
        create("tagforge") {
            storeFile = file("tagforge.keystore")
            storePassword = "tagforge"
            keyAlias = "tagforge"
            keyPassword = "tagforge"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("tagforge")
        }
        debug {
            signingConfig = signingConfigs.getByName("tagforge")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
}
