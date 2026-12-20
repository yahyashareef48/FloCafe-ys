package com.albaik.pos;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Fetches an update APK into a partial file that survives dropped connections and restarts:
 * each attempt asks the server for the bytes still missing (HTTP Range) and appends them.
 * Plain Java, so a JVM checks it against a local server (android/scripts/test-app-updater.sh).
 */
final class UpdateDownload {
    interface Progress {
        void update(long receivedBytes, long totalBytes);
    }

    private static final Pattern CONTENT_RANGE = Pattern.compile("bytes (\\d+)-(\\d+)/(\\d+|\\*)");
    private static final int MAX_REDIRECTS = 5;
    private static final long PROGRESS_INTERVAL_NS = 500_000_000L;

    private final int connectTimeoutMs;
    private final int readTimeoutMs;
    private final int retries;
    private final long retryDelayMs;

    UpdateDownload(int connectTimeoutMs, int readTimeoutMs, int retries, long retryDelayMs) {
        this.connectTimeoutMs = connectTimeoutMs;
        this.readTimeoutMs = readTimeoutMs;
        this.retries = retries;
        this.retryDelayMs = retryDelayMs;
    }

    /**
     * Leaves exactly {@code size} bytes in {@code part}, or throws. A dropped connection keeps
     * what arrived and retries; {@link CancellationException} keeps it for a later call.
     */
    void fetch(String url, File part, long size, boolean allowHttp, Progress progress, BooleanSupplier cancelled)
        throws UpdateChecks.Failure, InterruptedException {
        int attempt = 0;
        while (true) {
            if (cancelled.getAsBoolean()) throw new CancellationException();
            try {
                fetchOnce(url, part, size, allowHttp, progress, cancelled);
                return;
            } catch (IOException e) {
                attempt++;
                if (attempt > retries) {
                    throw new UpdateChecks.Failure("network", "The download stopped: " + e.getMessage());
                }
                Thread.sleep(retryDelayMs * attempt);
            }
        }
    }

    private void fetchOnce(String url, File part, long size, boolean allowHttp, Progress progress, BooleanSupplier cancelled)
        throws IOException, UpdateChecks.Failure {
        long have = part.isFile() ? part.length() : 0;
        if (have > size) {
            delete(part);
            have = 0;
        }
        if (have == size) return;
        HttpURLConnection connection = open(url, have, allowHttp);
        try {
            int status = connection.getResponseCode();
            boolean append;
            if (status == HttpURLConnection.HTTP_PARTIAL && have > 0) {
                Matcher range = CONTENT_RANGE.matcher(String.valueOf(connection.getHeaderField("Content-Range")));
                if (!range.matches() || Long.parseLong(range.group(1)) != have) {
                    throw new IOException("the server sent the wrong part of the file");
                }
                if (!"*".equals(range.group(3)) && Long.parseLong(range.group(3)) != size) {
                    delete(part);
                    throw new UpdateChecks.Failure("size-mismatch", "The server's file is " + range.group(3) + " bytes, expected " + size + ".");
                }
                append = true;
            } else if (status == HttpURLConnection.HTTP_OK) {
                long length = connection.getContentLengthLong();
                if (length >= 0 && length != size) {
                    delete(part);
                    throw new UpdateChecks.Failure("size-mismatch", "The server's file is " + length + " bytes, expected " + size + ".");
                }
                append = false;
                have = 0;
            } else if (status == 416) {
                // What we kept does not fit the server's file; start again.
                delete(part);
                throw new IOException("the server refused to resume");
            } else if (status >= 500) {
                throw new IOException("HTTP " + status);
            } else {
                throw new UpdateChecks.Failure("http", "The update server answered HTTP " + status + ".");
            }
            long received = have;
            long lastReport = 0;
            boolean overflow = false;
            byte[] buffer = new byte[64 * 1024];
            try (InputStream in = connection.getInputStream(); OutputStream out = new FileOutputStream(part, append)) {
                int read;
                while ((read = in.read(buffer)) > 0) {
                    if (cancelled.getAsBoolean()) throw new CancellationException();
                    if (received + read > size) {
                        overflow = true;
                        break;
                    }
                    received += read;
                    out.write(buffer, 0, read);
                    long now = System.nanoTime();
                    if (now - lastReport >= PROGRESS_INTERVAL_NS) {
                        lastReport = now;
                        progress.update(received, size);
                    }
                }
            }
            if (overflow) {
                delete(part);
                throw new UpdateChecks.Failure("size-mismatch", "The server sent more than the expected " + size + " bytes.");
            }
            progress.update(received, size);
            if (received < size) throw new IOException("the connection ended at " + received + " of " + size + " bytes");
        } finally {
            connection.disconnect();
        }
    }

    /** Follows redirects itself so the Range header goes to the final host and https never turns into http. */
    private HttpURLConnection open(String url, long from, boolean allowHttp) throws IOException, UpdateChecks.Failure {
        URL target = toUrl(null, url);
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!"https".equals(target.getProtocol()) && !(allowHttp && "http".equals(target.getProtocol()))) {
                throw new UpdateChecks.Failure("invalid", "The update address must use https: " + target);
            }
            HttpURLConnection connection = (HttpURLConnection) target.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(connectTimeoutMs);
            connection.setReadTimeout(readTimeoutMs);
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setRequestProperty("User-Agent", "AlBaikPOS-Android-Updater");
            if (from > 0) connection.setRequestProperty("Range", "bytes=" + from + "-");
            int status = connection.getResponseCode();
            boolean redirect = status == 301 || status == 302 || status == 303 || status == 307 || status == 308;
            if (!redirect) return connection;
            String location = connection.getHeaderField("Location");
            connection.disconnect();
            if (location == null) throw new UpdateChecks.Failure("http", "The update server redirected nowhere.");
            target = toUrl(target.toString(), location);
        }
        throw new UpdateChecks.Failure("http", "The update server redirected too many times.");
    }

    private static URL toUrl(String base, String reference) throws IOException, UpdateChecks.Failure {
        try {
            return (base == null ? URI.create(reference) : URI.create(base).resolve(reference)).toURL();
        } catch (IllegalArgumentException e) {
            throw new UpdateChecks.Failure("invalid", "Not a usable update address: " + reference);
        }
    }

    private static void delete(File file) {
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}
