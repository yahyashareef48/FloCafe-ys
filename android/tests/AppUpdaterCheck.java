package com.albaik.pos;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Random;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Checks the self-update decisions (UpdateChecks) and the resumable download (UpdateDownload)
 * against a local HTTP server that drops connections, ignores ranges, redirects and lies about
 * sizes. Runs on a plain JVM: android/scripts/test-app-updater.sh.
 */
public final class AppUpdaterCheck {
    static int checks;

    static void check(boolean ok, String what) {
        checks++;
        if (!ok) throw new AssertionError(what);
    }

    interface Step {
        void run() throws Exception;
    }

    static void fails(String code, Step step, String what) throws Exception {
        try {
            step.run();
        } catch (UpdateChecks.Failure failure) {
            check(code.equals(failure.code), what + ": expected " + code + ", got " + failure.code + " (" + failure.getMessage() + ")");
            return;
        }
        throw new AssertionError(what + ": expected failure " + code);
    }

    static final String SHA_A = "a".repeat(64);
    static final Set<String> KEY = Set.of("11".repeat(32));
    static final Set<String> OTHER_KEY = Set.of("22".repeat(32));
    static final UpdateChecks.ApkFacts INSTALLED = new UpdateChecks.ApkFacts("com.albaik.pos", 313000047, 24, KEY);

    static UpdateChecks.ApkFacts apk(String pkg, long code, int minSdk, Set<String> certs) {
        return new UpdateChecks.ApkFacts(pkg, code, minSdk, certs);
    }

    static void decisions() throws Exception {
        check(UpdateChecks.label("3.13.0", 313000048).equals("3.13.0 (build 48)"), "label shows the run number");
        check(UpdateChecks.label("3.13.0", 313010000).equals("3.13.0 (build 0)"), "label wraps at 10000 runs");

        check(UpdateChecks.isSha256Hex(SHA_A), "lowercase hex is a SHA-256");
        check(!UpdateChecks.isSha256Hex(SHA_A.toUpperCase()), "uppercase hex is refused");
        check(!UpdateChecks.isSha256Hex("abc"), "short hex is refused");
        check(!UpdateChecks.isSha256Hex(null), "null is refused");
        check(UpdateChecks.sha256Hex("abc".getBytes(StandardCharsets.US_ASCII))
            .equals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"), "SHA-256 matches the FIPS test vector");

        UpdateChecks.requireValidRequest("https://github.com/x/y/releases/download/t/a.apk", SHA_A, 10, 1, false);
        UpdateChecks.requireValidRequest("http://127.0.0.1:8765/a.apk", SHA_A, 10, 1, true);
        fails("invalid", () -> UpdateChecks.requireValidRequest("http://127.0.0.1:8765/a.apk", SHA_A, 10, 1, false), "release builds refuse http");
        fails("invalid", () -> UpdateChecks.requireValidRequest("ftp://host/a.apk", SHA_A, 10, 1, true), "other schemes are refused");
        fails("invalid", () -> UpdateChecks.requireValidRequest(null, SHA_A, 10, 1, true), "a missing URL is refused");
        fails("invalid", () -> UpdateChecks.requireValidRequest("https://h/a.apk", "xyz", 10, 1, false), "a bad hash is refused");
        fails("invalid", () -> UpdateChecks.requireValidRequest("https://h/a.apk", SHA_A, 0, 1, false), "a zero size is refused");
        fails("invalid", () -> UpdateChecks.requireValidRequest("https://h/a.apk", SHA_A, 10, 0, false), "a zero build is refused");

        UpdateChecks.requireSpace(200, 100, 0);
        UpdateChecks.requireSpace(150, 100, 50);
        fails("no-space", () -> UpdateChecks.requireSpace(199, 100, 0), "less than twice the APK is refused");

        UpdateChecks.requireFile(10, SHA_A, 10, SHA_A);
        fails("size-mismatch", () -> UpdateChecks.requireFile(9, SHA_A, 10, SHA_A), "a short file is refused");
        fails("hash-mismatch", () -> UpdateChecks.requireFile(10, "b".repeat(64), 10, SHA_A), "a changed file is refused");

        UpdateChecks.requireInstallable(apk("com.albaik.pos", 313000048, 24, KEY), INSTALLED, 313000048, 34);
        fails("not-an-apk", () -> UpdateChecks.requireInstallable(null, INSTALLED, 313000048, 34), "an unreadable file is refused");
        fails("package-mismatch", () -> UpdateChecks.requireInstallable(apk("com.evil", 313000048, 24, KEY), INSTALLED, 313000048, 34), "another app is refused");
        fails("certificate-mismatch", () -> UpdateChecks.requireInstallable(apk("com.albaik.pos", 313000048, 24, OTHER_KEY), INSTALLED, 313000048, 34), "another key is refused");
        fails("certificate-mismatch", () -> UpdateChecks.requireInstallable(apk("com.albaik.pos", 313000048, 24, Set.of()), INSTALLED, 313000048, 34), "an unsigned APK is refused");
        Set<String> extraSigner = new HashSet<>(KEY);
        extraSigner.addAll(OTHER_KEY);
        fails("certificate-mismatch", () -> UpdateChecks.requireInstallable(apk("com.albaik.pos", 313000048, 24, extraSigner), INSTALLED, 313000048, 34), "an extra signer is refused");
        fails("not-newer", () -> UpdateChecks.requireInstallable(apk("com.albaik.pos", 313000047, 24, KEY), INSTALLED, 313000047, 34), "the same build is refused");
        fails("not-newer", () -> UpdateChecks.requireInstallable(apk("com.albaik.pos", 313000046, 24, KEY), INSTALLED, 313000046, 34), "an older build is refused");
        fails("invalid", () -> UpdateChecks.requireInstallable(apk("com.albaik.pos", 313000049, 24, KEY), INSTALLED, 313000048, 34), "a build other than the one requested is refused");
        fails("min-sdk", () -> UpdateChecks.requireInstallable(apk("com.albaik.pos", 313000048, 35, KEY), INSTALLED, 313000048, 34), "a build for newer Android is refused");

        check(UpdateChecks.installFailure(UpdateChecks.STATUS_SUCCESS, null) == null, "success is not a failure");
        check(UpdateChecks.installFailure(UpdateChecks.STATUS_PENDING_USER_ACTION, null) == null, "waiting for the user is not a failure");
        int[] statuses = {1, 2, 3, 4, 5, 6, 7, 8, 99};
        String[] codes = {"unknown", "blocked", "aborted", "invalid", "conflict", "storage", "incompatible", "unknown", "unknown"};
        for (int i = 0; i < statuses.length; i++) {
            UpdateChecks.Failure failure = UpdateChecks.installFailure(statuses[i], "INSTALL_FAILED_X");
            check(failure != null && failure.code.equals(codes[i]), "status " + statuses[i] + " maps to " + codes[i]);
            check(failure.getMessage().contains("INSTALL_FAILED_X"), "the system's reason is kept for status " + statuses[i]);
        }
    }

    // ---- Download --------------------------------------------------------------------

    /** One request the test server saw. */
    static final class Seen {
        final String path;
        final String range;
        final int status;

        Seen(String path, String range, int status) {
            this.path = path;
            this.range = range;
            this.status = status;
        }
    }

    /** Scripted behaviour per request number, so one test can drop, then serve, then resume. */
    interface Behaviour {
        void serve(HttpExchange exchange, int requestNumber, List<Seen> seen) throws IOException;
    }

    static final class Server implements AutoCloseable {
        final HttpServer http;
        final List<Seen> seen = Collections.synchronizedList(new ArrayList<>());
        final AtomicInteger requests = new AtomicInteger();

        Server(Behaviour behaviour) throws IOException {
            http = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
            http.createContext("/", exchange -> {
                try {
                    behaviour.serve(exchange, requests.incrementAndGet(), seen);
                } catch (IOException ignored) {
                    // A deliberately dropped connection.
                } finally {
                    exchange.close();
                }
            });
            http.start();
        }

        String url(String path) {
            return "http://127.0.0.1:" + http.getAddress().getPort() + path;
        }

        @Override
        public void close() {
            http.stop(0);
        }
    }

    static void record(HttpExchange exchange, List<Seen> seen, int status) {
        seen.add(new Seen(exchange.getRequestURI().getPath(), exchange.getRequestHeaders().getFirst("Range"), status));
    }

    /** Serves {@code body}, honouring "Range: bytes=N-" when {@code ranges} is set; stops after {@code cut} bytes if positive. */
    static void serveBody(HttpExchange exchange, List<Seen> seen, byte[] body, boolean ranges, long cut) throws IOException {
        String range = exchange.getRequestHeaders().getFirst("Range");
        int from = 0;
        int status = 200;
        if (ranges && range != null && range.startsWith("bytes=") && range.endsWith("-")) {
            from = Integer.parseInt(range.substring(6, range.length() - 1));
            if (from >= body.length) {
                record(exchange, seen, 416);
                exchange.sendResponseHeaders(416, -1);
                return;
            }
            status = 206;
            exchange.getResponseHeaders().set("Content-Range", "bytes " + from + "-" + (body.length - 1) + "/" + body.length);
        }
        record(exchange, seen, status);
        exchange.sendResponseHeaders(status, body.length - from);
        OutputStream out = exchange.getResponseBody();
        int end = cut > 0 ? (int) Math.min(body.length, from + cut) : body.length;
        out.write(body, from, end - from);
        out.flush();
        if (end < body.length) throw new IOException("dropped on purpose");
    }

    static byte[] body(int size, long seed) {
        byte[] bytes = new byte[size];
        new Random(seed).nextBytes(bytes);
        return bytes;
    }

    static final UpdateDownload FAST = new UpdateDownload(2_000, 2_000, 3, 10);

    static File part(File dir, String name, byte[] prefix) throws IOException {
        File file = new File(dir, name);
        if (prefix != null) Files.write(file.toPath(), prefix);
        else Files.deleteIfExists(file.toPath());
        return file;
    }

    static void download(File dir) throws Exception {
        byte[] apk = body(1_000_003, 1);
        String sha = UpdateChecks.sha256Hex(apk);
        AtomicLong lastProgress = new AtomicLong(-1);
        UpdateDownload.Progress progress = (received, total) -> {
            check(total == apk.length, "progress reports the full size");
            check(received >= lastProgress.get(), "progress never goes back");
            lastProgress.set(received);
        };

        try (Server server = new Server((ex, n, seen) -> serveBody(ex, seen, apk, false, 0))) {
            File file = part(dir, "plain.part", null);
            FAST.fetch(server.url("/a.apk"), file, apk.length, true, progress, () -> false);
            check(Arrays.equals(Files.readAllBytes(file.toPath()), apk), "a plain download is byte for byte");
            check(UpdateChecks.sha256Hex(file).equals(sha), "the file hash matches the in-memory hash");
            check(lastProgress.get() == apk.length, "the last progress is the full size");
            check(server.seen.size() == 1 && server.seen.get(0).range == null, "a fresh download asks for the whole file");
        }

        try (Server server = new Server((ex, n, seen) -> serveBody(ex, seen, apk, true, 0))) {
            File file = part(dir, "resume.part", Arrays.copyOf(apk, 400_000));
            FAST.fetch(server.url("/a.apk"), file, apk.length, true, (r, t) -> { }, () -> false);
            check(Arrays.equals(Files.readAllBytes(file.toPath()), apk), "a resumed download is byte for byte");
            check(server.seen.size() == 1 && "bytes=400000-".equals(server.seen.get(0).range) && server.seen.get(0).status == 206,
                "a kept partial file is resumed with a Range request");
        }

        try (Server server = new Server((ex, n, seen) -> serveBody(ex, seen, apk, false, 0))) {
            File file = part(dir, "norange.part", Arrays.copyOf(apk, 400_000));
            FAST.fetch(server.url("/a.apk"), file, apk.length, true, (r, t) -> { }, () -> false);
            check(Arrays.equals(Files.readAllBytes(file.toPath()), apk), "a server that ignores Range still gives the right file");
        }

        try (Server server = new Server((ex, n, seen) -> serveBody(ex, seen, apk, true, n == 1 ? 300_000 : 0))) {
            File file = part(dir, "dropped.part", null);
            FAST.fetch(server.url("/a.apk"), file, apk.length, true, (r, t) -> { }, () -> false);
            check(Arrays.equals(Files.readAllBytes(file.toPath()), apk), "a dropped connection is resumed to the right file");
            check(server.seen.size() == 2 && server.seen.get(1).range != null && server.seen.get(1).status == 206,
                "the retry after a drop asks only for the missing bytes (" + (server.seen.size() > 1 ? server.seen.get(1).range : "none") + ")");
        }

        try (Server server = new Server((ex, n, seen) -> {
            if (n == 1) {
                record(ex, seen, 503);
                ex.sendResponseHeaders(503, -1);
            } else {
                serveBody(ex, seen, apk, true, 0);
            }
        })) {
            File file = part(dir, "busy.part", null);
            FAST.fetch(server.url("/a.apk"), file, apk.length, true, (r, t) -> { }, () -> false);
            check(Arrays.equals(Files.readAllBytes(file.toPath()), apk), "a server error is retried");
        }

        try (Server server = new Server((ex, n, seen) -> {
            if (ex.getRequestURI().getPath().equals("/latest/a.apk")) {
                record(ex, seen, 302);
                ex.getResponseHeaders().set("Location", "/download/t/a.apk");
                ex.sendResponseHeaders(302, -1);
            } else {
                serveBody(ex, seen, apk, true, 0);
            }
        })) {
            File file = part(dir, "redirect.part", Arrays.copyOf(apk, 10));
            FAST.fetch(server.url("/latest/a.apk"), file, apk.length, true, (r, t) -> { }, () -> false);
            check(Arrays.equals(Files.readAllBytes(file.toPath()), apk), "a redirect is followed");
            check(server.seen.size() == 2 && "bytes=10-".equals(server.seen.get(1).range), "the Range header follows the redirect");
        }

        try (Server server = new Server((ex, n, seen) -> {
            record(ex, seen, 404);
            ex.sendResponseHeaders(404, -1);
        })) {
            File file = part(dir, "missing.part", null);
            fails("http", () -> FAST.fetch(server.url("/a.apk"), file, apk.length, true, (r, t) -> { }, () -> false), "a missing file is an HTTP failure");
            check(server.requests.get() == 1, "a 404 is not retried");
        }

        try (Server server = new Server((ex, n, seen) -> serveBody(ex, seen, apk, true, 0))) {
            File file = part(dir, "short.part", null);
            fails("size-mismatch", () -> FAST.fetch(server.url("/a.apk"), file, apk.length + 1, true, (r, t) -> { }, () -> false),
                "a file of another size is refused from its Content-Length");
            check(!file.exists(), "a file of the wrong size is not kept");
            File resumed = part(dir, "short-resume.part", Arrays.copyOf(apk, 100));
            fails("size-mismatch", () -> FAST.fetch(server.url("/a.apk"), resumed, apk.length + 1, true, (r, t) -> { }, () -> false),
                "a file of another size is refused from its Content-Range");
            check(!resumed.exists(), "a partial file for another size is not kept");
        }

        try (Server server = new Server((ex, n, seen) -> {
            record(ex, seen, 200);
            ex.sendResponseHeaders(200, 0);
            ex.getResponseBody().write(apk);
        })) {
            File file = part(dir, "long.part", null);
            fails("size-mismatch", () -> FAST.fetch(server.url("/a.apk"), file, apk.length - 1, true, (r, t) -> { }, () -> false),
                "a stream longer than expected is refused");
            check(!file.exists(), "an overlong file is not kept");
        }

        fails("invalid", () -> FAST.fetch("http://127.0.0.1:1/a.apk", part(dir, "http.part", null), 10, false, (r, t) -> { }, () -> false),
            "release builds refuse to download over http");

        int closedPort;
        try (ServerSocket socket = new ServerSocket(0)) {
            closedPort = socket.getLocalPort();
        }
        int unreachable = closedPort;
        fails("network", () -> FAST.fetch("http://127.0.0.1:" + unreachable + "/a.apk", part(dir, "offline.part", null), 10, true, (r, t) -> { }, () -> false),
            "an unreachable server is a network failure after the retries");

        try (Server server = new Server((ex, n, seen) -> serveBody(ex, seen, apk, true, 0))) {
            File file = part(dir, "cancel.part", null);
            AtomicInteger reads = new AtomicInteger();
            try {
                FAST.fetch(server.url("/a.apk"), file, apk.length, true, (r, t) -> { }, () -> reads.incrementAndGet() > 3);
                throw new AssertionError("a cancelled download must stop");
            } catch (CancellationException expected) {
                check(file.isFile() && file.length() > 0 && file.length() < apk.length, "a cancelled download keeps its partial file");
            }
            FAST.fetch(server.url("/a.apk"), file, apk.length, true, (r, t) -> { }, () -> false);
            check(Arrays.equals(Files.readAllBytes(file.toPath()), apk), "a cancelled download resumes later");
            check(server.seen.get(server.seen.size() - 1).range != null, "the resume after a cancel uses Range");
        }

        try (Server server = new Server((ex, n, seen) -> serveBody(ex, seen, apk, true, 0))) {
            File file = part(dir, "done.part", apk);
            FAST.fetch(server.url("/a.apk"), file, apk.length, true, (r, t) -> { }, () -> false);
            check(server.requests.get() == 0, "a complete partial file needs no request");
        }
    }

    public static void main(String[] args) throws Exception {
        File dir = Files.createTempDirectory("app-updater-check").toFile();
        try {
            decisions();
            download(dir);
        } finally {
            File[] files = dir.listFiles();
            if (files != null) for (File file : files) Files.deleteIfExists(file.toPath());
            Files.deleteIfExists(dir.toPath());
        }
        System.out.println("AppUpdaterCheck: " + checks + " checks passed");
    }
}
