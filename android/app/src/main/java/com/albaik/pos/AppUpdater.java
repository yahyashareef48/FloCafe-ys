package com.albaik.pos;

import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The device half of self-update (main/android/app-update.ts owns the policy): device facts, a
 * resumable download into cacheDir/updates, verification, and the PackageInstaller session.
 * Calls return at once; downloads and installs report back through update.event.
 */
final class AppUpdater {
    private static final String TAG = "AlBaikUpdater";
    private static final String EVENT = "update.event";

    private final Context context;
    private final File dir;
    // Downloads, checks and installs run one at a time, in order.
    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private final UpdateDownload downloader = new UpdateDownload(15_000, 30_000, 3, 2_000);
    // "<versionCode>-<sha256>" of the latest download request; a running job for another key stops.
    private volatile String wanted;
    private volatile String running;

    AppUpdater(Context context) {
        this.context = context.getApplicationContext();
        dir = new File(this.context.getCacheDir(), "updates");
    }

    void register(ShellBridge bridge) {
        bridge.registerServiceHandler("update.deviceInfo", (method, params, reply) -> reply.success(deviceInfo()));
        bridge.registerServiceHandler("update.download", (method, params, reply) -> download(params, reply));
        bridge.registerServiceHandler("update.install", (method, params, reply) -> install(params, reply));
        bridge.registerServiceHandler("update.openInstallPermission",
            (method, params, reply) -> reply.success(Json.of("opened", openInstallPermission())));
        bridge.registerServiceHandler("update.discard", (method, params, reply) -> {
            wanted = null;
            work.execute(this::deleteAll);
            reply.success(new JSONObject());
        });
        work.execute(this::deleteInstalledBuilds);
    }

    // ---- update.deviceInfo ----------------------------------------------------------

    private JSONObject deviceInfo() {
        try {
            PackageInfo installed = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return new JSONObject()
                .put("packageName", context.getPackageName())
                .put("versionName", installed.versionName)
                .put("versionCode", versionCode(installed))
                .put("sdkInt", Build.VERSION.SDK_INT)
                .put("supportedAbis", new JSONArray(Build.SUPPORTED_ABIS))
                .put("debuggable", debuggable())
                .put("canRequestPackageInstalls", canRequestPackageInstalls())
                .put("unmetered", unmetered())
                .put("manufacturer", Build.MANUFACTURER)
                .put("model", Build.MODEL)
                .put("filesDir", context.getFilesDir().getAbsolutePath());
        } catch (PackageManager.NameNotFoundException | JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private boolean debuggable() {
        return (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    @SuppressWarnings("deprecation")
    private boolean canRequestPackageInstalls() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) return context.getPackageManager().canRequestPackageInstalls();
        return Settings.Secure.getInt(context.getContentResolver(), Settings.Secure.INSTALL_NON_MARKET_APPS, 0) == 1;
    }

    private boolean unmetered() {
        ConnectivityManager connectivity = context.getSystemService(ConnectivityManager.class);
        Network network = connectivity == null ? null : connectivity.getActiveNetwork();
        NetworkCapabilities capabilities = network == null ? null : connectivity.getNetworkCapabilities(network);
        return capabilities != null && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
    }

    // ---- update.download ------------------------------------------------------------

    private void download(JSONObject params, ShellBridge.Reply reply) {
        String url = params.optString("url", null);
        String sha256 = params.optString("sha256", null);
        long size = params.optLong("size", 0);
        long versionCode = params.optLong("versionCode", 0);
        String versionName = params.optString("versionName", "");
        String key = versionCode + "-" + sha256;
        reply.success(Json.of("accepted", true));
        if (key.equals(running)) return;
        wanted = key;
        work.execute(() -> {
            if (!key.equals(wanted)) return;
            running = key;
            try {
                stage(url, sha256, size, versionCode, versionName, key);
            } catch (UpdateChecks.Failure failure) {
                fail("download", failure);
            } catch (CancellationException replaced) {
                Log.i(TAG, "Download of build " + versionCode + " stopped for a newer request");
            } catch (Exception e) {
                Log.e(TAG, "Update download failed", e);
                fail("download", new UpdateChecks.Failure("unknown", String.valueOf(e)));
            } finally {
                running = null;
            }
        });
    }

    private void stage(String url, String sha256, long size, long versionCode, String versionName, String key) throws Exception {
        UpdateChecks.requireValidRequest(url, sha256, size, versionCode, debuggable());
        File apk = new File(dir, key + ".apk");
        if (apk.isFile() && apk.length() == size) {
            emitReady(versionCode, versionName);
            return;
        }
        File part = new File(dir, key + ".part");
        deleteAllExcept(part);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new UpdateChecks.Failure("storage", "Cannot create " + dir);
        UpdateChecks.requireSpace(dir.getUsableSpace(), size, part.isFile() ? part.length() : 0);
        Breadcrumbs.note(context, "update: downloading build " + versionCode);
        downloader.fetch(url, part, size, debuggable(),
            (received, total) -> emit(event("progress", "receivedBytes", received, "totalBytes", total)),
            () -> !key.equals(wanted));
        try {
            verify(part, sha256, size, versionCode);
        } catch (UpdateChecks.Failure failure) {
            delete(part);
            fail("verify", failure);
            return;
        }
        if (!part.renameTo(apk)) throw new UpdateChecks.Failure("storage", "Cannot keep the verified download.");
        Breadcrumbs.note(context, "update: build " + versionCode + " downloaded and verified");
        emitReady(versionCode, versionName);
    }

    private static void emitReady(long versionCode, String versionName) {
        emit(event("ready", "versionCode", versionCode, "versionName", versionName));
    }

    // ---- Verification ---------------------------------------------------------------

    private void verify(File apk, String sha256, long size, long requestedVersionCode) throws Exception {
        UpdateChecks.requireFile(apk.length(), UpdateChecks.sha256Hex(apk), size, sha256);
        PackageManager pm = context.getPackageManager();
        // Android 9 reads an archive's certificates only when GET_SIGNATURES is also set.
        int flags = signaturesFlag() | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? PackageManager.GET_SIGNING_CERTIFICATES : 0);
        UpdateChecks.ApkFacts candidate = facts(pm.getPackageArchiveInfo(apk.getPath(), flags));
        UpdateChecks.ApkFacts installed = facts(pm.getPackageInfo(context.getPackageName(), flags));
        UpdateChecks.requireInstallable(candidate, installed, requestedVersionCode, Build.VERSION.SDK_INT);
    }

    @SuppressWarnings("deprecation")
    private static int signaturesFlag() {
        return PackageManager.GET_SIGNATURES;
    }

    @SuppressWarnings("deprecation")
    private static UpdateChecks.ApkFacts facts(PackageInfo info) {
        if (info == null || info.applicationInfo == null) return null;
        Signature[] signers;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            signers = info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
        } else {
            signers = info.signatures;
        }
        Set<String> certificates = new HashSet<>();
        if (signers != null) for (Signature signer : signers) certificates.add(UpdateChecks.sha256Hex(signer.toByteArray()));
        return new UpdateChecks.ApkFacts(info.packageName, versionCode(info), info.applicationInfo.minSdkVersion, certificates);
    }

    @SuppressWarnings("deprecation")
    private static long versionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode;
    }

    // ---- update.install -------------------------------------------------------------

    private void install(JSONObject params, ShellBridge.Reply reply) {
        long versionCode = params.optLong("versionCode", 0);
        if (!canRequestPackageInstalls()) {
            openInstallPermission();
            reply.success(Json.of("status", "permission-needed"));
            return;
        }
        reply.success(Json.of("status", "committed"));
        work.execute(() -> {
            try {
                commit(versionCode);
            } catch (UpdateChecks.Failure failure) {
                fail("install", failure);
            } catch (Exception e) {
                Log.e(TAG, "Update install failed", e);
                fail("install", new UpdateChecks.Failure(e instanceof IOException ? "storage" : "unknown", String.valueOf(e)));
            }
        });
    }

    private void commit(long versionCode) throws Exception {
        File apk = staged(versionCode);
        if (apk == null) throw new UpdateChecks.Failure("invalid", "No verified download of build " + versionCode + "; download it again.");
        String sha256 = apk.getName().substring(apk.getName().indexOf('-') + 1, apk.getName().length() - ".apk".length());
        try {
            verify(apk, sha256, apk.length(), versionCode);
        } catch (UpdateChecks.Failure failure) {
            delete(apk);
            fail("verify", failure);
            return;
        }
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        for (PackageInstaller.SessionInfo old : installer.getMySessions()) abandon(installer, old.getSessionId());
        PackageInstaller.SessionParams sessionParams = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        sessionParams.setAppPackageName(context.getPackageName());
        sessionParams.setSize(apk.length());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            sessionParams.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) sessionParams.setRequestUpdateOwnership(true);
        int sessionId = installer.createSession(sessionParams);
        try (PackageInstaller.Session session = installer.openSession(sessionId)) {
            try (InputStream in = new FileInputStream(apk); OutputStream out = session.openWrite("base.apk", 0, apk.length())) {
                IoUtil.copy(in, out);
                session.fsync(out);
            }
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            // The installer adds the status extras, so the intent must be mutable.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
            PendingIntent status = PendingIntent.getBroadcast(context, sessionId, new Intent(context, UpdateStatusReceiver.class), flags);
            Breadcrumbs.note(context, "update: installing build " + versionCode + " (session " + sessionId + ")");
            session.commit(status.getIntentSender());
        } catch (IOException | RuntimeException e) {
            abandon(installer, sessionId);
            throw e;
        }
        emit(event("installing"));
    }

    private static void abandon(PackageInstaller installer, int sessionId) {
        try {
            installer.abandonSession(sessionId);
        } catch (RuntimeException e) {
            Log.w(TAG, "Could not abandon install session " + sessionId, e);
        }
    }

    private File staged(long versionCode) {
        File[] files = dir.listFiles((d, name) -> name.startsWith(versionCode + "-") && name.endsWith(".apk"));
        return files == null || files.length != 1 ? null : files[0];
    }

    /** The PackageInstaller session status, delivered to {@link UpdateStatusReceiver}. */
    static void onInstallStatus(Context context, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        Breadcrumbs.note(context, "update: installer status " + status + (message == null ? "" : " " + message));
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = confirmIntent(intent);
            if (confirm != null) {
                try {
                    context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                } catch (ActivityNotFoundException | SecurityException e) {
                    Log.e(TAG, "Could not show the install confirmation", e);
                }
            }
            emit(event("pending-user-action"));
            return;
        }
        UpdateChecks.Failure failure = UpdateChecks.installFailure(status, message);
        if (failure != null) fail("install", failure);
    }

    @SuppressWarnings("deprecation")
    private static Intent confirmIntent(Intent intent) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            ? intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class)
            : intent.getParcelableExtra(Intent.EXTRA_INTENT);
    }

    // ---- Unknown-apps permission ----------------------------------------------------

    private boolean openInstallPermission() {
        Intent screen = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.getPackageName()))
            : new Intent(Settings.ACTION_SECURITY_SETTINGS);
        for (Intent intent : new Intent[] {screen, new Intent(Settings.ACTION_SECURITY_SETTINGS)}) {
            try {
                context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                return true;
            } catch (ActivityNotFoundException e) {
                Log.w(TAG, "No settings screen for " + intent.getAction());
            }
        }
        return false;
    }

    // ---- Files and events -----------------------------------------------------------

    private void deleteInstalledBuilds() {
        long installed;
        try {
            installed = versionCode(context.getPackageManager().getPackageInfo(context.getPackageName(), 0));
        } catch (PackageManager.NameNotFoundException e) {
            return;
        }
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File file : files) {
            String name = file.getName();
            int dash = name.indexOf('-');
            try {
                if (dash < 0 || Long.parseLong(name.substring(0, dash)) <= installed) delete(file);
            } catch (NumberFormatException e) {
                delete(file);
            }
        }
    }

    private void deleteAll() {
        deleteAllExcept(null);
    }

    private void deleteAllExcept(File keep) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File file : files) if (!file.equals(keep)) delete(file);
    }

    private static void delete(File file) {
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    /** An update.event payload: the type, then field names and values in pairs. */
    private static JSONObject event(String type, Object... fields) {
        try {
            JSONObject data = new JSONObject().put("type", type);
            for (int i = 0; i < fields.length; i += 2) data.put((String) fields[i], fields[i + 1]);
            return data;
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
    }

    private static void fail(String phase, UpdateChecks.Failure failure) {
        Log.w(TAG, "Update " + phase + " failed (" + failure.code + "): " + failure.getMessage());
        emit(event("failed", "phase", phase, "code", failure.code, "message", failure.getMessage()));
    }

    private static void emit(JSONObject data) {
        ShellBridge.get().callNode(EVENT, data, new ShellBridge.Reply() {
            @Override
            public void success(Object result) {}

            @Override
            public void error(String message) {
                Log.w(TAG, "Could not report " + data.optString("type") + " to the POS server: " + message);
            }
        });
    }
}
