package dev.radarqueue.mesager;

import org.json.JSONException;
import org.json.JSONObject;

/** One stored message. {@code peer} is the bonded device's Bluetooth address. */
final class ChatMessage {
    enum State {
        /** Outgoing, not yet acknowledged by the peer. Retried while connected. */
        PENDING,
        /** Outgoing, the peer acknowledged this ID. */
        DELIVERED,
        /** Incoming, stored and acknowledged. */
        RECEIVED
    }

    final String id;
    final String peer;
    final boolean outgoing;
    final String text;
    final long createdAt;
    State state;
    int attempts;
    long lastSentAt;

    ChatMessage(String id, String peer, boolean outgoing, String text, long createdAt,
                State state, int attempts, long lastSentAt) {
        this.id = id;
        this.peer = peer;
        this.outgoing = outgoing;
        this.text = text;
        this.createdAt = createdAt;
        this.state = state;
        this.attempts = attempts;
        this.lastSentAt = lastSentAt;
    }

    JSONObject toJson() throws JSONException {
        return new JSONObject()
                .put("id", id)
                .put("peer", peer)
                .put("outgoing", outgoing)
                .put("text", text)
                .put("createdAt", createdAt)
                .put("state", state.name())
                .put("attempts", attempts)
                .put("lastSentAt", lastSentAt);
    }

    static ChatMessage fromJson(JSONObject o) throws JSONException {
        State state;
        try {
            state = State.valueOf(o.getString("state"));
        } catch (IllegalArgumentException e) {
            throw new JSONException("unknown state");
        }
        return new ChatMessage(
                o.getString("id"),
                o.getString("peer"),
                o.getBoolean("outgoing"),
                o.getString("text"),
                o.getLong("createdAt"),
                state,
                o.optInt("attempts", 0),
                o.optLong("lastSentAt", 0));
    }
}
