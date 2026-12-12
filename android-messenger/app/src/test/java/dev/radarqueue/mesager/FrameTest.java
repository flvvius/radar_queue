package dev.radarqueue.mesager;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.net.ProtocolException;
import java.util.Arrays;
import java.util.UUID;

public class FrameTest {
    private static Frame decode(byte[] bytes) throws IOException {
        return Frame.read(new DataInputStream(new ByteArrayInputStream(bytes)));
    }

    @Test
    public void messageAndAckRoundTrip() throws IOException {
        UUID id = UUID.randomUUID();
        Frame m = decode(Frame.message(id, "Ne vedem la scena mare, ăîșțâ").encode());
        assertEquals(Frame.TYPE_MESSAGE, m.type);
        assertEquals(id, m.id);
        assertEquals("Ne vedem la scena mare, ăîșțâ", m.text);

        Frame a = decode(Frame.ack(id).encode());
        assertEquals(Frame.TYPE_ACK, a.type);
        assertEquals(id, a.id);
        assertNull(a.text);
    }

    @Test
    public void rejectsBadFrames() {
        byte[] ok = Frame.message(UUID.randomUUID(), "salut").encode();

        byte[] version = ok.clone();
        version[0] = 2;
        assertThrows(ProtocolException.class, () -> decode(version));

        byte[] type = ok.clone();
        type[1] = 9;
        assertThrows(ProtocolException.class, () -> decode(type));

        byte[] badUtf8 = ok.clone();
        badUtf8[Frame.HEADER_BYTES] = (byte) 0xC3; // lead byte followed by ASCII
        assertThrows(ProtocolException.class, () -> decode(badUtf8));

        assertThrows(EOFException.class, () -> decode(Arrays.copyOf(ok, ok.length - 1)));
        assertThrows(IllegalArgumentException.class,
                () -> Frame.message(UUID.randomUUID(), new String(new char[Frame.MAX_BODY_BYTES + 1]).replace('\0', 'x')));
    }
}
