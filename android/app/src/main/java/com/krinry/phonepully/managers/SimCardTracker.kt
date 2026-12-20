package com.krinry.phonepully.managers

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.telephony.SubscriptionInfo
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import android.util.Log
import com.krinry.phonepully.data.models.SimCardItem

class SimCardTracker(private val context: Context) {

    @SuppressLint("MissingPermission")
    fun fetchActiveSims(): List<SimCardItem> {
        val simList = mutableListOf<SimCardItem>()

        try {
            val subscriptionManager = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP_MR1) {
                context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
            } else {
                null
            }

            val activeSubscriptions: List<SubscriptionInfo>? = subscriptionManager?.activeSubscriptionInfoList

            if (!activeSubscriptions.isNullOrEmpty()) {
                for (sub in activeSubscriptions) {
                    val subId = sub.subscriptionId
                    val slotIndex = sub.simSlotIndex
                    val displayName = sub.displayName?.toString() ?: "SIM ${slotIndex + 1}"
                    val carrierName = sub.carrierName?.toString() ?: "Carrier ${slotIndex + 1}"
                    val number = try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            subscriptionManager.getPhoneNumber(subId) ?: sub.number ?: ""
                        } else {
                            @Suppress("DEPRECATION")
                            sub.number ?: ""
                        }
                    } catch (e: Exception) {
                        ""
                    }
                    val countryIso = sub.countryIso ?: ""

                    simList.add(
                        SimCardItem(
                            subId = subId,
                            slotIndex = slotIndex,
                            displayName = displayName,
                            carrierName = carrierName,
                            number = number,
                            countryIso = countryIso
                        )
                    )
                }
            } else {
                // Fallback using TelephonyManager for basic SIM detection
                val telephonyManager = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
                val simState = telephonyManager?.simState ?: TelephonyManager.SIM_STATE_UNKNOWN
                if (telephonyManager != null && simState == TelephonyManager.SIM_STATE_READY) {
                    val carrier = telephonyManager.simOperatorName.ifEmpty { "Default SIM" }
                    val country = telephonyManager.simCountryIso ?: ""
                    simList.add(
                        SimCardItem(
                            subId = 1,
                            slotIndex = 0,
                            displayName = "SIM 1 ($carrier)",
                            carrierName = carrier,
                            number = "",
                            countryIso = country
                        )
                    )
                }
            }
        } catch (e: SecurityException) {
            Log.w(TAG, "READ_PHONE_STATE permission not granted yet: ${e.message}")
        } catch (e: Exception) {
            Log.e(TAG, "Error querying active SIM cards", e)
        }

        return simList
    }

    companion object {
        private const val TAG = "SimCardTracker"
    }
}
