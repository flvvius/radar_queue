package dev.radarqueue.mesager;

import android.util.AtomicFile;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.UUID;

/**
 * Messages in app-private storage, written atomically after every change, so an
 * incoming message is persisted before its ACK is sent and pending sends survive
 * a restart. Used from the main thread only.
 */
final class MessageStore {
    private static final String TAG = "MessageStore";
    /** Oldest non-pending messages beyond this are dropped (with their dedup memory). */
    private static final int MAX_STORED = 1000;

    private final AtomicFile file;
    private final List<ChatMessage> messages = new ArrayList<>();

    MessageStore(File dir) {
        file = new AtomicFile(new File(dir, "messages.json"));
        load();
    }

    ChatMessage addOutgoing(String peer, String text) {
        ChatMessage m = new ChatMessage(UUID.randomUUID().toString(), peer, true, text,
                System.currentTimeMillis(), ChatMessage.State.PENDING, 0, 0);
        messages.add(m);
        trim();
        save();
        return m;
    }

    /** @return false if this peer already sent this ID (a retry); the caller still ACKs it. */
    boolean addIncoming(String peer, String id, String text) {
        if (find(peer, id, false) != null) return false;
        messages.add(new ChatMessage(id, peer, false, text, System.currentTimeMillis(),
                ChatMessage.State.RECEIVED, 0, 0));
        trim();
        save();
        return true;
    }

    /** ACKs are only accepted from the peer the message was addressed to. */
    boolean markDelivered(String peer, String id) {
        ChatMessage m = find(peer, id, true);
        if (m == null || m.state != ChatMessage.State.PENDING) return false;
        m.state = ChatMessage.State.DELIVERED;
        save();
        return true;
    }

    void markAttempt(ChatMessage m, long now) {
        m.attempts++;
        m.lastSentAt = now;
        save();
    }

    List<ChatMessage> pendingFor(String peer) {
        List<ChatMessage> out = new ArrayList<>();
        for (ChatMessage m : messages) {
            if (m.state == ChatMessage.State.PENDING && m.peer.equals(peer)) out.add(m);
        }
        return out;
    }

    List<ChatMessage> conversation(String peer) {
        List<ChatMessage> out = new ArrayList<>();
        for (ChatMessage m : messages) {
            if (m.peer.equals(peer)) out.add(m);
        }
        return out;
    }

    private ChatMessage find(String peer, String id, boolean outgoing) {
        for (ChatMessage m : messages) {
            if (m.outgoing == outgoing && m.id.equals(id) && m.peer.equals(peer)) return m;
        }
        return null;
    }

    private void trim() {
        int excess = messages.size() - MAX_STORED;
        for (Iterator<ChatMessage> it = messages.iterator(); excess > 0 && it.hasNext(); ) {
            if (it.next().state != ChatMessage.State.PENDING) {
                it.remove();
                excess--;
            }
        }
    }

    private void load() {
        try {
            JSONArray array = new JSONArray(new String(file.readFully(), StandardCharsets.UTF_8));
            for (int i = 0; i < array.length(); i++) {
                messages.add(ChatMessage.fromJson(array.getJSONObject(i)));
            }
        } catch (FileNotFoundException e) {
            // First run.
        } catch (IOException | JSONException e) {
            Log.e(TAG, "Unreadable message store; starting empty", e);
            messages.clear();
        }
    }

    private void save() {
        FileOutputStream out = null;
        try {
            JSONArray array = new JSONArray();
            for (ChatMessage m : messages) array.put(m.toJson());
            out = file.startWrite();
            out.write(array.toString().getBytes(StandardCharsets.UTF_8));
            file.finishWrite(out);
        } catch (IOException | JSONException e) {
            if (out != null) file.failWrite(out);
            Log.e(TAG, "Could not save messages", e);
        }
    }
}
