package com.wavespestcontrol.portal;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationManagerCompat;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Tells the Waves server that an alert showed up on this phone (docs/mobile/alert-receipts.md).
 *
 * Firebase shows an alert itself while the app is closed and never calls onMessageReceived for it, so the receipt is
 * sent from handleIntent, which runs for every message on Firebase's own background thread. The alert goes first and is
 * never changed. No receipt is sent when alerts, or this kind of alert, are off on the phone.
 */
public class AlertReceiptMessagingService extends MessagingService {

    private static final String ENDPOINT = "https://portal.wavespestcontrol.com/api/alert-arrivals";
    private static final int TIME_LIMIT_MS = 4000;
    private static final String CHANNEL_EXTRA = "gcm.n.android_channel_id";

    @Override
    public void handleIntent(Intent intent) {
        super.handleIntent(intent);
        String token = intent.getStringExtra("arrivalToken");
        if (token != null && !token.isEmpty() && alertsShow(intent.getStringExtra(CHANNEL_EXTRA))) {
            sendReceipt(token);
        }
    }

    private boolean alertsShow(String channelId) {
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || channelId == null) return true;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        NotificationChannel channel = manager == null ? null : manager.getNotificationChannel(channelId);
        return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    private void sendReceipt(String token) {
        HttpURLConnection post = null;
        try {
            byte[] body = new JSONObject().put("token", token).toString().getBytes(StandardCharsets.UTF_8);
            post = (HttpURLConnection) new URL(ENDPOINT).openConnection();
            post.setRequestMethod("POST");
            post.setConnectTimeout(TIME_LIMIT_MS);
            post.setReadTimeout(TIME_LIMIT_MS);
            post.setDoOutput(true);
            post.setFixedLengthStreamingMode(body.length);
            post.setRequestProperty("Content-Type", "application/json");
            try (OutputStream out = post.getOutputStream()) {
                out.write(body);
            }
            post.getResponseCode();
        } catch (Exception offline) {
            // No receipt: the server sends the text instead.
        } finally {
            if (post != null) post.disconnect();
        }
    }
}
