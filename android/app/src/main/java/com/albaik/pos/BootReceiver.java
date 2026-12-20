package com.albaik.pos;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.util.Log;

/** Starts the POS server after a reboot or an app update, so other devices reconnect on their own. */
public class BootReceiver extends BroadcastReceiver {
    private static final String UPDATE_CHANNEL = "updates";
    private static final int UPDATED_NOTIFICATION_ID = 2;

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        boolean replaced = Intent.ACTION_MY_PACKAGE_REPLACED.equals(action);
        boolean relevant = Intent.ACTION_BOOT_COMPLETED.equals(action) || replaced;
        // Screen devices run no server.
        if (relevant && AppMode.mode(context) == AppMode.Mode.MAIN) {
            NodeService.start(context);
        }
        if (replaced) notifyUpdated(context);
    }

    @SuppressWarnings("deprecation")
    private static void notifyUpdated(Context context) {
        try {
            PackageInfo installed = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? installed.getLongVersionCode() : installed.versionCode;
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                manager.createNotificationChannel(new NotificationChannel(UPDATE_CHANNEL,
                    context.getString(R.string.update_channel), NotificationManager.IMPORTANCE_DEFAULT));
            }
            PendingIntent open = PendingIntent.getActivity(context, 0, new Intent(context, LauncherActivity.class),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(context, UPDATE_CHANNEL)
                : new Notification.Builder(context);
            manager.notify(UPDATED_NOTIFICATION_ID, builder
                .setContentTitle(context.getString(R.string.update_installed, UpdateChecks.label(installed.versionName, versionCode)))
                .setContentText(context.getString(R.string.update_tap_to_open))
                .setSmallIcon(R.drawable.ic_stat_server)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build());
        } catch (Exception e) {
            // The update itself has applied; only the notice is lost.
            Log.w("AlBaikBoot", "Could not post the update notification", e);
        }
    }
}
