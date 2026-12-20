# Phone Pully Proguard Rules
-keepattributes *Annotation*
-keepclassmembers class * {
    @androidx.annotation.Keep *;
}
-keep class com.nexusguard.agent.data.models.** { *; }
-keep class com.nexusguard.agent.receivers.** { *; }
-keep class com.nexusguard.agent.services.** { *; }
