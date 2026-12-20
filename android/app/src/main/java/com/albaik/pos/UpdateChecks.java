package com.albaik.pos;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Collections;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * The self-update decisions, kept free of Android types so a plain JVM can check them
 * (android/scripts/test-app-updater.sh). Failure codes are the ones the update.event
 * contract with main/android/app-update.ts names.
 */
final class UpdateChecks {
    private static final Pattern SHA256_HEX = Pattern.compile("[0-9a-f]{64}");

    // PackageInstaller.STATUS_* values; they are public API constants and never change.
    static final int STATUS_PENDING_USER_ACTION = -1;
    static final int STATUS_SUCCESS = 0;
    static final int STATUS_FAILURE_BLOCKED = 2;
    static final int STATUS_FAILURE_ABORTED = 3;
    static final int STATUS_FAILURE_INVALID = 4;
    static final int STATUS_FAILURE_CONFLICT = 5;
    static final int STATUS_FAILURE_STORAGE = 6;
    static final int STATUS_FAILURE_INCOMPATIBLE = 7;

    private UpdateChecks() {}

    /** A step that cannot go on; {@code code} is one of the contract's failure codes. */
    static final class Failure extends Exception {
        private static final long serialVersionUID = 1L;
        final String code;

        Failure(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    /** What Android reports about an APK file or the installed app. */
    static final class ApkFacts {
        final String packageName;
        final long versionCode;
        final int minSdk;
        final Set<String> certificateSha256;

        ApkFacts(String packageName, long versionCode, int minSdk, Set<String> certificateSha256) {
            this.packageName = packageName;
            this.versionCode = versionCode;
            this.minSdk = minSdk;
            this.certificateSha256 = Collections.unmodifiableSet(certificateSha256);
        }
    }

    static String label(String versionName, long versionCode) {
        return versionName + " (build " + versionCode % 10000 + ")";
    }

    static boolean isSha256Hex(String value) {
        return value != null && SHA256_HEX.matcher(value).matches();
    }

    /** Checks an update.download request before anything is fetched. */
    static void requireValidRequest(String url, String sha256, long size, long versionCode, boolean debuggable) throws Failure {
        String scheme = url == null ? "" : url.toLowerCase(Locale.ROOT);
        boolean https = scheme.startsWith("https://");
        if (!https && !(debuggable && scheme.startsWith("http://"))) {
            throw new Failure("invalid", "The update address must use https: " + url);
        }
        if (!isSha256Hex(sha256)) throw new Failure("invalid", "The update has no valid SHA-256.");
        if (size <= 0) throw new Failure("invalid", "The update has no valid size.");
        if (versionCode <= 0) throw new Failure("invalid", "The update has no valid build number.");
    }

    /** The download and the installer's copy of it both need room: about twice the APK. */
    static void requireSpace(long usableBytes, long size, long alreadyDownloaded) throws Failure {
        long needed = 2 * size - alreadyDownloaded;
        if (usableBytes < needed) {
            throw new Failure("no-space", "Free up " + megabytes(needed - usableBytes) + " MB on the tablet to download this update.");
        }
    }

    static void requireFile(long actualSize, String actualSha256, long expectedSize, String expectedSha256) throws Failure {
        if (actualSize != expectedSize) {
            throw new Failure("size-mismatch", "The download is " + actualSize + " bytes, expected " + expectedSize + ".");
        }
        if (!expectedSha256.equals(actualSha256)) {
            throw new Failure("hash-mismatch", "The download's SHA-256 does not match the release.");
        }
    }

    /** The checks Android does not make for us, or makes only after the POS has been stopped. */
    static void requireInstallable(ApkFacts candidate, ApkFacts installed, long requestedVersionCode, int sdkInt) throws Failure {
        if (candidate == null) throw new Failure("not-an-apk", "The download is not an Android app.");
        if (!installed.packageName.equals(candidate.packageName)) {
            throw new Failure("package-mismatch", "The download is " + candidate.packageName + ", not " + installed.packageName + ".");
        }
        if (candidate.certificateSha256.isEmpty() || !candidate.certificateSha256.equals(installed.certificateSha256)) {
            throw new Failure("certificate-mismatch", "The download is not signed with this app's key.");
        }
        if (candidate.versionCode <= installed.versionCode) {
            throw new Failure("not-newer", "Build " + candidate.versionCode + " is not newer than the installed build " + installed.versionCode + ".");
        }
        if (candidate.versionCode != requestedVersionCode) {
            throw new Failure("invalid", "The download is build " + candidate.versionCode + ", but build " + requestedVersionCode + " was requested.");
        }
        if (candidate.minSdk > sdkInt) {
            throw new Failure("min-sdk", "This update needs Android API " + candidate.minSdk + "; the tablet has " + sdkInt + ".");
        }
    }

    /** Null for statuses that are not failures. */
    static Failure installFailure(int status, String systemMessage) {
        if (status == STATUS_SUCCESS || status == STATUS_PENDING_USER_ACTION) return null;
        String code;
        switch (status) {
            case STATUS_FAILURE_BLOCKED:
                code = "blocked";
                break;
            case STATUS_FAILURE_ABORTED:
                code = "aborted";
                break;
            case STATUS_FAILURE_INVALID:
                code = "invalid";
                break;
            case STATUS_FAILURE_CONFLICT:
                code = "conflict";
                break;
            case STATUS_FAILURE_STORAGE:
                code = "storage";
                break;
            case STATUS_FAILURE_INCOMPATIBLE:
                code = "incompatible";
                break;
            default:
                code = "unknown";
        }
        String detail = systemMessage == null || systemMessage.isEmpty() ? "status " + status : systemMessage;
        return new Failure(code, "Android did not install the update: " + detail);
    }

    static String sha256Hex(byte[] bytes) {
        return hex(digest().digest(bytes));
    }

    static String sha256Hex(File file) throws IOException {
        MessageDigest digest = digest();
        byte[] buffer = new byte[64 * 1024];
        try (InputStream in = new FileInputStream(file)) {
            int read;
            while ((read = in.read(buffer)) > 0) digest.update(buffer, 0, read);
        }
        return hex(digest.digest());
    }

    private static MessageDigest digest() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) out.append(String.format(Locale.ROOT, "%02x", b));
        return out.toString();
    }

    private static long megabytes(long bytes) {
        return (bytes + (1 << 20) - 1) >> 20;
    }
}
