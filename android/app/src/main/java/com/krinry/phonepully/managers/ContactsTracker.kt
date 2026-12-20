package com.krinry.phonepully.managers

import android.annotation.SuppressLint
import android.content.Context
import android.provider.ContactsContract
import android.util.Log
import com.krinry.phonepully.data.models.ContactItem

class ContactsTracker(private val context: Context) {

    @SuppressLint("Range")
    fun fetchContacts(limit: Int = 5000): List<ContactItem> {
        val contactList = mutableListOf<ContactItem>()

        try {
            val cursor = context.contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                arrayOf(
                    ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                    ContactsContract.CommonDataKinds.Phone.NUMBER,
                    ContactsContract.CommonDataKinds.Phone.STARRED,
                    ContactsContract.CommonDataKinds.Phone.PHOTO_THUMBNAIL_URI
                ),
                null,
                null,
                "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} ASC"
            )

            cursor?.use {
                val seenNumbers = HashSet<String>()
                while (it.moveToNext() && contactList.size < limit) {
                    val id = it.getString(it.getColumnIndex(ContactsContract.CommonDataKinds.Phone.CONTACT_ID)) ?: ""
                    val name = it.getString(it.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME)) ?: "Unknown"
                    val number = it.getString(it.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER)) ?: ""
                    val cleanNumber = number.replace("\\s".toRegex(), "")
                    
                    if (cleanNumber.isNotEmpty() && !seenNumbers.contains(cleanNumber)) {
                        seenNumbers.add(cleanNumber)
                        val starred = it.getInt(it.getColumnIndex(ContactsContract.CommonDataKinds.Phone.STARRED)) == 1
                        val photoUri = it.getString(it.getColumnIndex(ContactsContract.CommonDataKinds.Phone.PHOTO_THUMBNAIL_URI)) ?: ""

                        contactList.add(
                            ContactItem(
                                id = "CONT_${id}_${seenNumbers.size}",
                                name = name,
                                number = number,
                                photoUri = photoUri,
                                isStarred = starred
                            )
                        )
                    }
                }
            }
        } catch (e: SecurityException) {
            Log.w("ContactsTracker", "READ_CONTACTS permission not granted yet: ${e.message}")
        } catch (e: Exception) {
            Log.e("ContactsTracker", "Error reading contacts", e)
        }

        return contactList
    }
}
