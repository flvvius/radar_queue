package dev.radarqueue.mesager;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothServerSocket;
import android.bluetooth.BluetoothSocket;
import android.os.Handler;
import android.os.Looper;

import java.io.BufferedInputStream;
import java.io.Closeable;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.ProtocolException;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/**
 * A single secure RFCOMM link to one bonded peer. Secure sockets require the
 * bonding link key, so the remote address is an authenticated identity.
 *
 * <p>Each listen/connect/stop starts a new generation; callbacks from an older
 * generation are dropped. All {@link Listener} calls happen on the main thread.
 * Callers must hold BLUETOOTH_CONNECT on Android 12+.
 */
@SuppressLint("MissingPermission")
final class PeerLink {
    enum State { IDLE, LISTENING, CONNECTING, CONNECTED }

    interface Listener {
        void onStateChanged(State state, BluetoothDevice peer);

        void onFrame(BluetoothDevice peer, Frame frame);

        void onLinkError(int messageRes);
    }

    static final UUID SERVICE_UUID = UUID.fromString("b6e3f1a0-7c2d-4e59-8a1b-3d5c9f0e2a74");
    private static final String SERVICE_NAME = "RadarQueue Mesager";

    private final BluetoothAdapter adapter;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService writer = Executors.newSingleThreadExecutor();

    private final Object lock = new Object();
    private int generation;
    private BluetoothServerSocket server;
    private BluetoothSocket socket;
    private OutputStream out;

    PeerLink(BluetoothAdapter adapter, Listener listener) {
        this.adapter = adapter;
        this.listener = listener;
    }

    /** Waits for {@code expected} to connect; re-listens after the link drops until {@link #stop()}. */
    void listen(BluetoothDevice expected) {
        final int gen = restart();
        listener.onStateChanged(State.LISTENING, expected);
        new Thread(() -> listenLoop(gen, expected), "bt-listen").start();
    }

    void connect(BluetoothDevice device) {
        final int gen = restart();
        listener.onStateChanged(State.CONNECTING, device);
        new Thread(() -> connectOnce(gen, device), "bt-connect").start();
    }

    void stop() {
        restart();
        listener.onStateChanged(State.IDLE, null);
    }

    void shutdown() {
        restart();
        writer.shutdownNow();
    }

    /** Queues one frame. Returns false when no link is up; delivery is confirmed only by an ACK. */
    boolean send(Frame frame) {
        final byte[] bytes = frame.encode();
        final OutputStream o;
        final BluetoothSocket s;
        synchronized (lock) {
            o = out;
            s = socket;
        }
        if (o == null) return false;
        try {
            writer.execute(() -> {
                try {
                    o.write(bytes);
                    o.flush();
                } catch (IOException e) {
                    closeQuietly(s); // ends the reader, which reports the drop
                }
            });
            return true;
        } catch (RejectedExecutionException e) {
            return false;
        }
    }

    private void listenLoop(int gen, BluetoothDevice expected) {
        while (isCurrent(gen)) {
            BluetoothSocket accepted = null;
            try {
                BluetoothServerSocket ss =
                        adapter.listenUsingRfcommWithServiceRecord(SERVICE_NAME, SERVICE_UUID);
                if (!setServer(gen, ss)) {
                    closeQuietly(ss);
                    return;
                }
                try {
                    while (accepted == null) {
                        BluetoothSocket s = ss.accept();
                        if (isExpected(s.getRemoteDevice(), expected)) {
                            accepted = s;
                        } else {
                            closeQuietly(s);
                            post(gen, () -> listener.onLinkError(R.string.err_wrong_peer));
                        }
                    }
                } finally {
                    closeQuietly(ss);
                    setServer(gen, null);
                }
            } catch (IOException | SecurityException e) {
                post(gen, () -> {
                    listener.onLinkError(R.string.err_listen_failed);
                    listener.onStateChanged(State.IDLE, null);
                });
                return;
            }
            serve(gen, accepted);
            post(gen, () -> listener.onStateChanged(State.LISTENING, expected));
        }
    }

    private void connectOnce(int gen, BluetoothDevice device) {
        BluetoothSocket s = null;
        try {
            if (device.getBondState() != BluetoothDevice.BOND_BONDED) {
                throw new IOException("peer is not bonded");
            }
            s = device.createRfcommSocketToServiceRecord(SERVICE_UUID);
            if (!setSocket(gen, s, null)) {
                closeQuietly(s);
                return;
            }
            s.connect();
        } catch (IOException | SecurityException e) {
            closeQuietly(s);
            post(gen, () -> {
                listener.onLinkError(R.string.err_connect_failed);
                listener.onStateChanged(State.IDLE, null);
            });
            return;
        }
        serve(gen, s);
        post(gen, () -> listener.onStateChanged(State.IDLE, null));
    }

    /** Reads frames until the link drops. */
    private void serve(int gen, BluetoothSocket s) {
        final BluetoothDevice peer = s.getRemoteDevice();
        try {
            DataInputStream in = new DataInputStream(new BufferedInputStream(s.getInputStream()));
            if (!setSocket(gen, s, s.getOutputStream())) return;
            post(gen, () -> listener.onStateChanged(State.CONNECTED, peer));
            while (true) {
                final Frame frame = Frame.read(in);
                post(gen, () -> listener.onFrame(peer, frame));
            }
        } catch (ProtocolException e) {
            post(gen, () -> listener.onLinkError(R.string.err_protocol));
        } catch (IOException e) {
            post(gen, () -> listener.onLinkError(R.string.err_connection_lost));
        } finally {
            closeQuietly(s);
            synchronized (lock) {
                if (socket == s) {
                    socket = null;
                    out = null;
                }
            }
        }
    }

    private static boolean isExpected(BluetoothDevice remote, BluetoothDevice expected) {
        return remote.getAddress().equalsIgnoreCase(expected.getAddress())
                && remote.getBondState() == BluetoothDevice.BOND_BONDED;
    }

    private int restart() {
        synchronized (lock) {
            generation++;
            closeQuietly(server);
            closeQuietly(socket);
            server = null;
            socket = null;
            out = null;
            return generation;
        }
    }

    private boolean isCurrent(int gen) {
        synchronized (lock) {
            return gen == generation;
        }
    }

    private boolean setServer(int gen, BluetoothServerSocket ss) {
        synchronized (lock) {
            if (gen != generation) return false;
            server = ss;
            return true;
        }
    }

    private boolean setSocket(int gen, BluetoothSocket s, OutputStream o) {
        synchronized (lock) {
            if (gen != generation) return false;
            socket = s;
            out = o;
            return true;
        }
    }

    private void post(int gen, Runnable r) {
        main.post(() -> {
            if (isCurrent(gen)) r.run();
        });
    }

    private static void closeQuietly(Closeable c) {
        if (c == null) return;
        try {
            c.close();
        } catch (IOException ignored) {
            // Already closed.
        }
    }
}
