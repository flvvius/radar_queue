package dev.radarqueue.mesager;

import java.io.DataInputStream;
import java.io.IOException;
import java.net.ProtocolException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * One wire frame. Big-endian layout, 20-byte header:
 * <pre>
 *   u8  version (= 1)
 *   u8  type    (1 = MESSAGE, 2 = ACK)
 *   16B message ID (UUID, most significant bits first)
 *   u16 body length in bytes (MESSAGE: 1..1024, ACK: 0)
 *   ... UTF-8 body
 * </pre>
 * Any violation is a {@link ProtocolException}; the caller closes the link.
 */
final class Frame {
    static final int VERSION = 1;
    static final int TYPE_MESSAGE = 1;
    static final int TYPE_ACK = 2;
    static final int MAX_BODY_BYTES = 1024;
    static final int HEADER_BYTES = 20;

    final int type;
    final UUID id;
    /** Message text, or {@code null} for an ACK. */
    final String text;

    private Frame(int type, UUID id, String text) {
        this.type = type;
        this.id = id;
        this.text = text;
    }

    static Frame message(UUID id, String text) {
        if (!fits(text)) {
            throw new IllegalArgumentException("body must be 1.." + MAX_BODY_BYTES + " UTF-8 bytes");
        }
        return new Frame(TYPE_MESSAGE, id, text);
    }

    static Frame ack(UUID id) {
        return new Frame(TYPE_ACK, id, null);
    }

    static boolean fits(String text) {
        int n = text.getBytes(StandardCharsets.UTF_8).length;
        return n > 0 && n <= MAX_BODY_BYTES;
    }

    byte[] encode() {
        byte[] body = type == TYPE_MESSAGE ? text.getBytes(StandardCharsets.UTF_8) : new byte[0];
        return ByteBuffer.allocate(HEADER_BYTES + body.length)
                .put((byte) VERSION)
                .put((byte) type)
                .putLong(id.getMostSignificantBits())
                .putLong(id.getLeastSignificantBits())
                .putShort((short) body.length)
                .put(body)
                .array();
    }

    /** Blocks until one whole frame is read. Throws {@link java.io.EOFException} at end of stream. */
    static Frame read(DataInputStream in) throws IOException {
        int version = in.readUnsignedByte();
        if (version != VERSION) {
            throw new ProtocolException("unsupported version " + version);
        }
        int type = in.readUnsignedByte();
        UUID id = new UUID(in.readLong(), in.readLong());
        int length = in.readUnsignedShort();
        switch (type) {
            case TYPE_ACK:
                if (length != 0) throw new ProtocolException("ACK with body");
                return ack(id);
            case TYPE_MESSAGE:
                if (length == 0 || length > MAX_BODY_BYTES) {
                    throw new ProtocolException("bad body length " + length);
                }
                byte[] body = new byte[length];
                in.readFully(body);
                return new Frame(TYPE_MESSAGE, id, decodeStrict(body));
            default:
                throw new ProtocolException("unknown type " + type);
        }
    }

    private static String decodeStrict(byte[] body) throws ProtocolException {
        try {
            return StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(body))
                    .toString();
        } catch (CharacterCodingException e) {
            throw new ProtocolException("body is not valid UTF-8");
        }
    }
}
