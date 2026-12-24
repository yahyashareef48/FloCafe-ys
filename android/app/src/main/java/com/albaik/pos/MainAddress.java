package com.albaik.pos;

import java.util.regex.Pattern;

/** Which main device a Screen stays with. Free of Android classes, so a plain JVM can check it. */
final class MainAddress {
    /** 100.64.0.0/10, the range private VPNs such as Tailscale give their devices. */
    private static final Pattern VPN =
        Pattern.compile("100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}");

    private MainAddress() {}

    /**
     * Whether a Screen that lost its main device should move to one found on this Wi-Fi. A VPN
     * address never changes and works from anywhere; a Wi-Fi address would strand the Screen
     * once it leaves the store.
     */
    static boolean shouldFollow(String savedHost, String savedName, String foundHost, String foundName) {
        if (VPN.matcher(savedHost).matches()) return false;
        if (!savedName.isEmpty() && !savedName.equals(foundName)) return false;
        return !foundHost.equals(savedHost);
    }
}
