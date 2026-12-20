package com.krinry.phonepully.managers

import android.annotation.SuppressLint
import android.content.ContentUris
import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.util.Size
import com.krinry.phonepully.data.models.MediaItem
import java.io.ByteArrayOutputStream

class MediaTracker(private val context: Context) {

    @SuppressLint("Range")
    fun fetchRecentMedia(limit: Int = 100): List<MediaItem> {
        val mediaList = mutableListOf<MediaItem>()

        try {
            // 1. Fetch Images
            val imageCursor = context.contentResolver.query(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                arrayOf(
                    MediaStore.Images.Media._ID,
                    MediaStore.Images.Media.DISPLAY_NAME,
                    MediaStore.Images.Media.SIZE,
                    MediaStore.Images.Media.DATE_ADDED
                ),
                null,
                null,
                "${MediaStore.Images.Media.DATE_ADDED} DESC"
            )

            imageCursor?.use {
                var thumbCount = 0
                var imgCount = 0
                val maxImages = limit * 3 / 4
                while (it.moveToNext() && imgCount < maxImages) {
                    imgCount++
                    val id = it.getString(it.getColumnIndex(MediaStore.Images.Media._ID)) ?: ""
                    val name = it.getString(it.getColumnIndex(MediaStore.Images.Media.DISPLAY_NAME)) ?: "Photo.jpg"
                    val sizeBytes = it.getLong(it.getColumnIndex(MediaStore.Images.Media.SIZE))
                    val dateAdded = it.getLong(it.getColumnIndex(MediaStore.Images.Media.DATE_ADDED)) * 1000L

                    var thumbnailBase64 = ""
                    if (thumbCount < 32 && id.isNotEmpty()) {
                        try {
                            val uri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id.toLong())
                            val bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                context.contentResolver.loadThumbnail(uri, Size(480, 480), null)
                            } else {
                                @Suppress("DEPRECATION")
                                MediaStore.Images.Thumbnails.getThumbnail(
                                    context.contentResolver,
                                    id.toLong(),
                                    MediaStore.Images.Thumbnails.MINI_KIND,
                                    null
                                )
                            }
                            if (bitmap != null) {
                                val stream = ByteArrayOutputStream()
                                bitmap.compress(Bitmap.CompressFormat.JPEG, 75, stream)
                                thumbnailBase64 = "data:image/jpeg;base64," + Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
                                thumbCount++
                            }
                        } catch (e: Exception) {
                            Log.w("MediaTracker", "Could not load thumbnail for image: ${e.message}")
                        }
                    }

                    val formattedSize = formatSize(sizeBytes)
                    val imgUri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id.toLongOrNull() ?: 0L).toString()
                    mediaList.add(
                        MediaItem(
                            id = "IMG_$id",
                            title = name,
                            type = "IMAGE",
                            size = formattedSize,
                            timestamp = dateAdded,
                            contentUri = imgUri,
                            mimeType = "image/jpeg",
                            thumbnail = thumbnailBase64
                        )
                    )
                }
            }

            // 2. Fetch Videos
            val videoCursor = context.contentResolver.query(
                MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                arrayOf(
                    MediaStore.Video.Media._ID,
                    MediaStore.Video.Media.DISPLAY_NAME,
                    MediaStore.Video.Media.SIZE,
                    MediaStore.Video.Media.DATE_ADDED
                ),
                null,
                null,
                "${MediaStore.Video.Media.DATE_ADDED} DESC"
            )

            videoCursor?.use {
                var thumbCount = 0
                var vidCount = 0
                val maxVideos = limit / 4
                while (it.moveToNext() && vidCount < maxVideos) {
                    vidCount++
                    val id = it.getString(it.getColumnIndex(MediaStore.Video.Media._ID)) ?: ""
                    val name = it.getString(it.getColumnIndex(MediaStore.Video.Media.DISPLAY_NAME)) ?: "Video.mp4"
                    val sizeBytes = it.getLong(it.getColumnIndex(MediaStore.Video.Media.SIZE))
                    val dateAdded = it.getLong(it.getColumnIndex(MediaStore.Video.Media.DATE_ADDED)) * 1000L

                    var thumbnailBase64 = ""
                    if (thumbCount < 16 && id.isNotEmpty()) {
                        try {
                            val uri = ContentUris.withAppendedId(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, id.toLong())
                            val bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                context.contentResolver.loadThumbnail(uri, Size(480, 480), null)
                            } else {
                                @Suppress("DEPRECATION")
                                MediaStore.Video.Thumbnails.getThumbnail(
                                    context.contentResolver,
                                    id.toLong(),
                                    MediaStore.Video.Thumbnails.MINI_KIND,
                                    null
                                )
                            }
                            if (bitmap != null) {
                                val stream = ByteArrayOutputStream()
                                bitmap.compress(Bitmap.CompressFormat.JPEG, 75, stream)
                                thumbnailBase64 = "data:image/jpeg;base64," + Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
                                thumbCount++
                            }
                        } catch (e: Exception) {
                            Log.w("MediaTracker", "Could not load thumbnail for video: ${e.message}")
                        }
                    }

                    val formattedSize = formatSize(sizeBytes)
                    val vidUri = ContentUris.withAppendedId(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, id.toLongOrNull() ?: 0L).toString()
                    mediaList.add(
                        MediaItem(
                            id = "VID_$id",
                            title = name,
                            type = "VIDEO",
                            size = formattedSize,
                            timestamp = dateAdded,
                            contentUri = vidUri,
                            mimeType = "video/mp4",
                            thumbnail = thumbnailBase64
                        )
                    )
                }
            }
        } catch (e: SecurityException) {
            Log.w("MediaTracker", "Media storage permission not granted: ${e.message}")
        } catch (e: Exception) {
            Log.e("MediaTracker", "Error querying MediaStore", e)
        }

        return mediaList.sortedByDescending { it.timestamp }
    }

    fun fetchFullMediaData(mediaId: String, type: String): com.krinry.phonepully.data.models.MediaDownloadItem? {
        val cleanId = mediaId.removePrefix("IMG_").removePrefix("VID_")
        val isVideo = type.equals("VIDEO", ignoreCase = true) || mediaId.startsWith("VID_")
        val contentUri = if (isVideo) {
            ContentUris.withAppendedId(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, cleanId.toLongOrNull() ?: return null)
        } else {
            ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cleanId.toLongOrNull() ?: return null)
        }

        return try {
            if (!isVideo) {
                // Read full image
                val inputStream = context.contentResolver.openInputStream(contentUri) ?: return null
                val bitmap = android.graphics.BitmapFactory.decodeStream(inputStream)
                inputStream.close()
                if (bitmap != null) {
                    val stream = ByteArrayOutputStream()
                    val scaled = if (bitmap.width > 1920 || bitmap.height > 1920) {
                        val maxDim = maxOf(bitmap.width, bitmap.height)
                        val ratio = 1920f / maxDim
                        Bitmap.createScaledBitmap(bitmap, (bitmap.width * ratio).toInt(), (bitmap.height * ratio).toInt(), true)
                    } else {
                        bitmap
                    }
                    scaled.compress(Bitmap.CompressFormat.JPEG, 85, stream)
                    val base64 = "data:image/jpeg;base64," + Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
                    com.krinry.phonepully.data.models.MediaDownloadItem(
                        id = mediaId,
                        name = "Photo_$cleanId.jpg",
                        type = "IMAGE",
                        data = base64,
                        mimeType = "image/jpeg",
                        sizeBytes = stream.size().toLong(),
                        timestamp = System.currentTimeMillis()
                    )
                } else null
            } else {
                // Read video up to 8MB
                val inputStream = context.contentResolver.openInputStream(contentUri) ?: return null
                val buffer = ByteArrayOutputStream()
                val temp = ByteArray(16384)
                var bytesRead: Int
                var totalBytes = 0
                val maxBytes = 8 * 1024 * 1024
                while (inputStream.read(temp).also { bytesRead = it } != -1 && totalBytes < maxBytes) {
                    buffer.write(temp, 0, bytesRead)
                    totalBytes += bytesRead
                }
                inputStream.close()
                val base64 = "data:video/mp4;base64," + Base64.encodeToString(buffer.toByteArray(), Base64.NO_WRAP)
                com.krinry.phonepully.data.models.MediaDownloadItem(
                    id = mediaId,
                    name = "Video_$cleanId.mp4",
                    type = "VIDEO",
                    data = base64,
                    mimeType = "video/mp4",
                    sizeBytes = totalBytes.toLong(),
                    timestamp = System.currentTimeMillis()
                )
            }
        } catch (e: Exception) {
            Log.e("MediaTracker", "Error reading full media $mediaId", e)
            null
        }
    }

    private fun formatSize(bytes: Long): String {
        val mb = bytes.toDouble() / (1024 * 1024)
        return if (mb >= 1.0) {
            String.format("%.1f MB", mb)
        } else {
            val kb = bytes / 1024
            "$kb KB"
        }
    }
}
