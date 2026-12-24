package com.albaik.pos;

/** Checks which main device a Screen stays with. Runs on a plain JVM: android/scripts/test-main-address.sh. */
public final class MainAddressCheck {
    static int checks;

    static void check(boolean expected, String savedHost, String savedName, String foundHost, String foundName, String what) {
        checks++;
        if (MainAddress.shouldFollow(savedHost, savedName, foundHost, foundName) != expected) throw new AssertionError(what);
    }

    public static void main(String[] args) {
        for (String vpn : new String[] {"100.64.0.1", "100.79.5.6", "100.99.1.1", "100.101.102.103", "100.119.0.9", "100.127.255.254"}) {
            check(false, vpn, "", "192.168.1.20", "Flo", vpn + " typed or scanned: stays on the VPN address in the store's Wi-Fi");
            check(false, vpn, "Flo", "192.168.1.20", "Flo", vpn + " saved with a service name: still stays");
        }
        for (String wifi : new String[] {"192.168.1.20", "10.0.0.5", "172.16.3.4", "100.63.255.255", "100.128.0.1", "100.6.4.1", "1100.64.0.1", "flo.local"}) {
            check(true, wifi, "", "192.168.1.30", "Flo", wifi + " typed: follows the main device to its new address");
            check(true, wifi, "Flo", "192.168.1.30", "Flo", wifi + " discovered: follows the same service");
            check(false, wifi, "Flo", "192.168.1.30", "Flo (2)", wifi + " discovered: ignores another store's service");
            check(false, wifi, "Flo", wifi, "Flo", wifi + " unchanged: nothing to follow");
        }
        System.out.println("MainAddress: " + checks + " checks passed");
    }
}
