package hu.barthazi.webserver;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.MulticastSocket;
import java.net.NetworkInterface;
import java.net.SocketAddress;
import java.net.SocketTimeoutException;
import java.util.Enumeration;
import java.util.Locale;

/**
 * Answers mDNS queries for {@code <name>.local} with this device's IPv4 address, so
 * a laptop on the same network can open {@code http://<name>.local:<port>/}.
 *
 * Android's NsdManager only advertises services under the device's own host
 * name; there is no system API for a host name of one's choosing. This is the
 * minimum that makes one resolvable: join the mDNS group, answer A (and ANY)
 * questions for the name, announce on start and say goodbye on stop. No probing
 * for conflicts — two phones with the same name would both answer, which the
 * app should avoid by letting the user pick the name.
 */
final class MdnsHostResponder {

    private static final String TAG = "BoogieWebserver";
    private static final String GROUP = "224.0.0.251";
    private static final int PORT = 5353;
    private static final int TTL = 120;
    private static final int TYPE_A = 1;
    private static final int TYPE_ANY = 255;

    private final Context context;
    private final String hostname;       // "peeksmith" — without .local
    private final String fqdn;           // "peeksmith.local"
    private final byte[] address;        // IPv4, network order
    private final InetAddress group;

    private volatile boolean running;
    private MulticastSocket socket;
    private Thread thread;
    private WifiManager.MulticastLock lock;

    MdnsHostResponder(Context context, String hostname, byte[] address) throws IOException {
        this.context = context.getApplicationContext();
        this.hostname = hostname;
        this.fqdn = hostname + ".local";
        this.address = address;
        this.group = InetAddress.getByName(GROUP);
    }

    String hostname() {
        return hostname;
    }

    /** "PeekSmith.local." → "peeksmith"; anything unusable → null. */
    static String sanitize(String raw) {
        if (raw == null) return null;
        String s = raw.trim().toLowerCase(Locale.ROOT);
        while (s.endsWith(".")) s = s.substring(0, s.length() - 1);
        if (s.endsWith(".local")) s = s.substring(0, s.length() - ".local".length());
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) out.append(c);
            else if (c == '-' || c == ' ' || c == '_') out.append('-');
        }
        String name = out.toString().replaceAll("-+", "-").replaceAll("^-|-$", "");
        if (name.isEmpty()) return null;
        return name.length() > 63 ? name.substring(0, 63) : name;
    }

    void start() throws IOException {
        // Wi-Fi drivers drop multicast unless something holds the lock.
        WifiManager wifi = (WifiManager) context.getSystemService(Context.WIFI_SERVICE);
        if (wifi != null) {
            lock = wifi.createMulticastLock("boogie-webserver-mdns");
            lock.setReferenceCounted(false);
            lock.acquire();
        }

        // Share port 5353 with the system's own responder.
        MulticastSocket s = new MulticastSocket(null);
        s.setReuseAddress(true);
        s.bind(new InetSocketAddress(PORT));
        s.setTimeToLive(255);
        s.setSoTimeout(1000);
        NetworkInterface iface = interfaceFor(address);
        if (iface != null) {
            s.joinGroup(new InetSocketAddress(group, PORT), iface);
        } else {
            joinDefault(s);
        }
        socket = s;
        running = true;

        thread = new Thread(new Runnable() {
            @Override
            public void run() {
                loop();
            }
        }, "boogie-mdns-host");
        thread.setDaemon(true);
        thread.start();

        // Unsolicited announcement, twice, a second apart (RFC 6762 §8.3).
        send(build(TTL), new InetSocketAddress(group, PORT));
        new Thread(new Runnable() {
            @Override
            public void run() {
                try { Thread.sleep(1000); } catch (InterruptedException ignored) { }
                if (running) send(build(TTL), new InetSocketAddress(group, PORT));
            }
        }, "boogie-mdns-announce").start();
    }

    void stop() {
        if (!running) return;
        running = false;
        // Goodbye: TTL 0 tells caches to forget the name now, not in two minutes.
        send(build(0), new InetSocketAddress(group, PORT));
        MulticastSocket s = socket;
        socket = null;
        if (s != null) s.close();
        if (lock != null) {
            try { lock.release(); } catch (Exception ignored) { }
            lock = null;
        }
    }

    @SuppressWarnings("deprecation")
    private void joinDefault(MulticastSocket s) throws IOException {
        s.joinGroup(group);
    }

    private static NetworkInterface interfaceFor(byte[] address) {
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface iface = ifaces.nextElement();
                Enumeration<InetAddress> addrs = iface.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress a = addrs.nextElement();
                    if (a instanceof Inet4Address && java.util.Arrays.equals(a.getAddress(), address)) return iface;
                }
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private void loop() {
        byte[] buf = new byte[1500];
        while (running) {
            MulticastSocket s = socket;
            if (s == null) break;
            DatagramPacket packet = new DatagramPacket(buf, buf.length);
            try {
                s.receive(packet);
            } catch (SocketTimeoutException e) {
                continue;
            } catch (IOException e) {
                if (running) Log.w(TAG, "mDNS receive: " + e.getMessage());
                break;
            }
            try {
                handle(packet);
            } catch (RuntimeException e) {
                // A malformed packet from someone else's device must not kill the loop.
            }
        }
    }

    private void handle(DatagramPacket packet) {
        byte[] d = packet.getData();
        int len = packet.getLength();
        if (len < 12) return;
        int flags = u16(d, 2);
        if ((flags & 0x8000) != 0) return;                 // a response, not a question
        int qdcount = u16(d, 4);
        int off = 12;
        boolean asked = false, unicast = false;
        for (int i = 0; i < qdcount && off < len; i++) {
            int[] cursor = { off };
            String name = readName(d, len, cursor);
            off = cursor[0];
            if (off + 4 > len) return;
            int qtype = u16(d, off);
            int qclass = u16(d, off + 2);
            off += 4;
            if (name != null && name.equalsIgnoreCase(fqdn) && (qtype == TYPE_A || qtype == TYPE_ANY)) {
                asked = true;
                if ((qclass & 0x8000) != 0) unicast = true;   // QU bit: reply straight back
            }
        }
        if (!asked) return;
        SocketAddress to = unicast ? packet.getSocketAddress() : new InetSocketAddress(group, PORT);
        send(build(TTL), to);
    }

    private void send(byte[] payload, SocketAddress to) {
        MulticastSocket s = socket;
        if (s == null) return;
        try {
            s.send(new DatagramPacket(payload, payload.length, to));
        } catch (IOException e) {
            Log.w(TAG, "mDNS send: " + e.getMessage());
        }
    }

    /** One authoritative answer: <fqdn> IN A <address>, cache-flush bit set. */
    private byte[] build(int ttl) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(64);
        writeU16(out, 0);          // id
        writeU16(out, 0x8400);     // response, authoritative
        writeU16(out, 0);          // qdcount
        writeU16(out, 1);          // ancount
        writeU16(out, 0);          // nscount
        writeU16(out, 0);          // arcount
        for (String label : fqdn.split("\\.")) {
            byte[] b = label.getBytes(java.nio.charset.StandardCharsets.US_ASCII);
            out.write(b.length);
            out.write(b, 0, b.length);
        }
        out.write(0);
        writeU16(out, TYPE_A);
        writeU16(out, 0x8001);     // IN + cache-flush
        out.write((ttl >>> 24) & 0xff); out.write((ttl >>> 16) & 0xff); out.write((ttl >>> 8) & 0xff); out.write(ttl & 0xff);
        writeU16(out, 4);
        out.write(address, 0, 4);
        return out.toByteArray();
    }

    private static void writeU16(ByteArrayOutputStream out, int v) {
        out.write((v >>> 8) & 0xff);
        out.write(v & 0xff);
    }

    private static int u16(byte[] d, int off) {
        return ((d[off] & 0xff) << 8) | (d[off + 1] & 0xff);
    }

    /** DNS name at cursor[0]; follows compression pointers; leaves cursor after the name. */
    private static String readName(byte[] d, int len, int[] cursor) {
        StringBuilder sb = new StringBuilder();
        int off = cursor[0];
        int jumps = 0;
        int end = -1;
        while (off < len) {
            int l = d[off] & 0xff;
            if (l == 0) { off++; break; }
            if ((l & 0xC0) == 0xC0) {
                if (off + 1 >= len || ++jumps > 8) return null;
                int ptr = ((l & 0x3f) << 8) | (d[off + 1] & 0xff);
                if (end < 0) end = off + 2;
                off = ptr;
                continue;
            }
            if (off + 1 + l > len) return null;
            if (sb.length() > 0) sb.append('.');
            sb.append(new String(d, off + 1, l, java.nio.charset.StandardCharsets.US_ASCII));
            off += 1 + l;
        }
        cursor[0] = end < 0 ? off : end;
        return sb.toString();
    }
}
