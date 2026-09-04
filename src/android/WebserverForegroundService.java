package hu.barthazi.webserver;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * Keeps the process out of the cached state while the server runs.
 *
 * A backgrounded app (screen locked, another app in front) is a cached process:
 * Android 12+ freezes it outright, so the listener thread stops with it and
 * nothing answers — not even the native ping. A foreground service is the one
 * thing that keeps a process alive, and it costs a persistent notification,
 * which is honest: the phone is running a server the user switched on.
 *
 * Started with the title/text the app passes ({@code start({foreground: {...}})});
 * stopped with {@code stopService()} — onDestroy drops the notification.
 */
public class WebserverForegroundService extends Service {

    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_TEXT = "text";

    private static final String CHANNEL_ID = "boogie_webserver";
    private static final int NOTIFICATION_ID = 0x5753; // "WS"

    static Intent intentFor(Context context, String title, String text) {
        Intent intent = new Intent(context, WebserverForegroundService.class);
        intent.putExtra(EXTRA_TITLE, title);
        intent.putExtra(EXTRA_TEXT, text);
        return intent;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
        String text = intent != null ? intent.getStringExtra(EXTRA_TEXT) : null;
        if (title == null || title.isEmpty()) title = "Web server";
        if (text == null) text = "";

        Notification notification = buildNotification(title, text);
        // Android 14 rejects a foreground service that does not state its type,
        // and the type must match the manifest (dataSync).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        // Not sticky: if the system kills us, the app decides whether to start again.
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForegroundLegacy();
        }
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    private void stopForegroundLegacy() {
        stopForeground(true);
    }

    @SuppressWarnings("deprecation")
    private Notification buildNotification(String title, String text) {
        Context context = getApplicationContext();
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null && manager.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Local web server",
                        NotificationManager.IMPORTANCE_LOW);
                channel.setDescription("Shown while the app answers on the local network.");
                channel.setShowBadge(false);
                manager.createNotificationChannel(channel);
            }
            builder = new Notification.Builder(context, CHANNEL_ID);
        } else {
            builder = new Notification.Builder(context);
        }

        builder.setContentTitle(title)
               .setContentText(text)
               .setSmallIcon(context.getApplicationInfo().icon)
               .setOngoing(true);

        // Tapping the notification brings the app back.
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch != null) {
            launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int piFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0;
            builder.setContentIntent(PendingIntent.getActivity(context, 0, launch, piFlags));
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            builder.setCategory(Notification.CATEGORY_SERVICE);
        }
        return builder.build();
    }
}
