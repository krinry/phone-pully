package com.krinry.phonepully.managers

import android.annotation.SuppressLint
import android.content.Context
import android.location.Location
import android.util.Log
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.krinry.phonepully.data.models.DeviceLocation

class LocationTracker(private val context: Context) {

    private val fusedClient: FusedLocationProviderClient =
        LocationServices.getFusedLocationProviderClient(context)

    @SuppressLint("MissingPermission")
    fun fetchCurrentLocation(onLocationReceived: (DeviceLocation?) -> Unit) {
        try {
            fusedClient.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, null)
                .addOnSuccessListener { location: Location? ->
                    if (location != null) {
                        val devLocation = DeviceLocation(
                            latitude = location.latitude,
                            longitude = location.longitude,
                            accuracy = location.accuracy,
                            timestamp = System.currentTimeMillis(),
                            speed = if (location.hasSpeed()) location.speed * 3.6f else 0.0f
                        )
                        onLocationReceived(devLocation)
                    } else {
                        // Fallback to last known location
                        fusedClient.lastLocation.addOnSuccessListener { lastLoc ->
                            if (lastLoc != null) {
                                onLocationReceived(
                                    DeviceLocation(
                                        latitude = lastLoc.latitude,
                                        longitude = lastLoc.longitude,
                                        accuracy = lastLoc.accuracy,
                                        timestamp = System.currentTimeMillis(),
                                        speed = 0.0f
                                    )
                                )
                            } else {
                                onLocationReceived(null)
                            }
                        }
                    }
                }
                .addOnFailureListener { e ->
                    Log.e("LocationTracker", "Error fetching location", e)
                    onLocationReceived(null)
                }
        } catch (e: SecurityException) {
            Log.e("LocationTracker", "Location permissions missing", e)
            onLocationReceived(null)
        }
    }
}
