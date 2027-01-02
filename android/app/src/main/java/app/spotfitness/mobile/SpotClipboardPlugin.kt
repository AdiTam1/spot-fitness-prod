package app.spotfitness.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.util.Base64
import androidx.core.content.FileProvider
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File

/** Puts a photo on the device clipboard, for other apps. The WebView's own clipboard takes text only. */
@CapacitorPlugin(name = "SpotClipboard")
class SpotClipboardPlugin : Plugin() {

    @PluginMethod
    fun copyImage(call: PluginCall) {
        val base64 = call.getString("base64")
        if (base64.isNullOrEmpty()) {
            call.reject("missing image")
            return
        }
        try {
            val dir = File(context.cacheDir, "clipboard")
            dir.mkdirs()
            // only the photo that is on the clipboard now is kept; a new name, because apps cache by uri
            dir.listFiles()?.forEach { it.delete() }
            val file = File(dir, "spot-photo-${System.currentTimeMillis()}.jpg")
            file.writeBytes(Base64.decode(base64, Base64.DEFAULT))
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            // the system lets the app that pastes read this one uri
            clipboard.setPrimaryClip(ClipData.newUri(context.contentResolver, "SPOT", uri))
            call.resolve()
        } catch (e: Exception) {
            call.reject("copy failed", e)
        }
    }
}
