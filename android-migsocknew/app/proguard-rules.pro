-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod
-dontwarn android.webkit.**
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

-keep class id.migsock.newapp.MainActivity$MigSockJsBridge { *; }
-keep class id.migsock.newapp.KeepAliveForegroundService { *; }
-keep class id.migsock.newapp.LocalMigServer { *; }
