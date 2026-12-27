# Add project specific ProGuard rules here.
# Keep Capacitor plugin methods and annotations if minification is enabled in the future.
-keepattributes SourceFile,LineNumberTable
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
}
