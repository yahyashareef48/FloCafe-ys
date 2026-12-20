package com.albaik.pos;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Receives install session results; not exported, so only the system's PendingIntent reaches it. */
public class UpdateStatusReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        AppUpdater.onInstallStatus(context, intent);
    }
}
