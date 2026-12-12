package dev.radarqueue.mesager;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ListView;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

import java.text.DateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.UUID;

/** Single screen: pick a bonded phone, listen or connect, exchange short texts. */
@SuppressLint("MissingPermission") // every Bluetooth call runs after prepareBluetooth() succeeds
public final class MainActivity extends Activity implements PeerLink.Listener {
    private static final int REQ_PERMISSION = 1;
    private static final int REQ_ENABLE = 2;
    /** A pending message is re-sent at most this often while connected. */
    private static final long RETRY_INTERVAL_MS = 4000;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<BluetoothDevice> paired = new ArrayList<>();
    private final List<ChatMessage> shown = new ArrayList<>();
    private final DateFormat timeFormat = DateFormat.getTimeInstance(DateFormat.SHORT);

    private BluetoothAdapter adapter;
    private PeerLink link;
    private MessageStore store;
    private boolean ready;
    private PeerLink.State linkState = PeerLink.State.IDLE;
    private BluetoothDevice linkPeer;

    private Spinner peerSpinner;
    private Button listenButton;
    private Button connectButton;
    private Button disconnectButton;
    private Button sendButton;
    private TextView statusText;
    private TextView pendingText;
    private EditText input;
    private ArrayAdapter<String> peerAdapter;
    private ArrayAdapter<ChatMessage> messagesAdapter;

    private final Runnable retryTick = new Runnable() {
        @Override
        public void run() {
            resendPending(false);
            handler.postDelayed(this, RETRY_INTERVAL_MS);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        peerSpinner = findViewById(R.id.peer_spinner);
        listenButton = findViewById(R.id.listen_button);
        connectButton = findViewById(R.id.connect_button);
        disconnectButton = findViewById(R.id.disconnect_button);
        sendButton = findViewById(R.id.send_button);
        statusText = findViewById(R.id.status_text);
        pendingText = findViewById(R.id.pending_text);
        input = findViewById(R.id.message_input);
        ListView messageList = findViewById(R.id.message_list);

        store = new MessageStore(getFilesDir());

        peerAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, new ArrayList<>());
        peerAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        peerSpinner.setAdapter(peerAdapter);
        peerSpinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int position, long id) {
                refreshMessages();
                updateUi();
            }

            @Override
            public void onNothingSelected(AdapterView<?> parent) {
                refreshMessages();
                updateUi();
            }
        });

        messagesAdapter = new ArrayAdapter<ChatMessage>(this, android.R.layout.simple_list_item_2,
                android.R.id.text1, shown) {
            @Override
            public View getView(int position, View convertView, ViewGroup parent) {
                View row = super.getView(position, convertView, parent);
                bindMessage(row, getItem(position));
                return row;
            }
        };
        messageList.setAdapter(messagesAdapter);

        listenButton.setOnClickListener(v -> onListen());
        connectButton.setOnClickListener(v -> onConnect());
        disconnectButton.setOnClickListener(v -> link.stop());
        sendButton.setOnClickListener(v -> onSend());

        BluetoothManager manager = getSystemService(BluetoothManager.class);
        adapter = manager == null ? null : manager.getAdapter();
        if (adapter == null) {
            statusText.setText(R.string.err_no_bluetooth);
            updateUi();
            return;
        }
        link = new PeerLink(adapter, this);
        handler.postDelayed(retryTick, RETRY_INTERVAL_MS);
        prepareBluetooth();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Pick up phones paired in system settings while we were away.
        if (ready && linkState == PeerLink.State.IDLE) loadPairedDevices();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(retryTick);
        if (link != null) link.shutdown();
        super.onDestroy();
    }

    // ---- Bluetooth readiness ----

    private void prepareBluetooth() {
        ready = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT}, REQ_PERMISSION);
            return;
        }
        if (!adapter.isEnabled()) {
            startActivityForResult(new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE), REQ_ENABLE);
            return;
        }
        ready = true;
        loadPairedDevices();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != REQ_PERMISSION) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            prepareBluetooth();
        } else {
            statusText.setText(R.string.err_permission);
            updateUi();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_ENABLE) return;
        if (adapter.isEnabled()) {
            prepareBluetooth();
        } else {
            statusText.setText(R.string.err_bluetooth_off);
            updateUi();
        }
    }

    private void loadPairedDevices() {
        BluetoothDevice previous = selectedPeer();
        paired.clear();
        paired.addAll(adapter.getBondedDevices());
        paired.sort((a, b) -> label(a).compareToIgnoreCase(label(b)));
        peerAdapter.clear();
        int select = 0;
        for (int i = 0; i < paired.size(); i++) {
            peerAdapter.add(label(paired.get(i)));
            if (previous != null && previous.getAddress().equals(paired.get(i).getAddress())) select = i;
        }
        if (!paired.isEmpty()) peerSpinner.setSelection(select);
        refreshMessages();
        updateUi();
    }

    // ---- User actions ----

    private void onListen() {
        if (!ready) {
            prepareBluetooth();
            return;
        }
        BluetoothDevice peer = selectedPeer();
        if (peer != null) link.listen(peer);
    }

    private void onConnect() {
        if (!ready) {
            prepareBluetooth();
            return;
        }
        BluetoothDevice peer = selectedPeer();
        if (peer != null) link.connect(peer);
    }

    private void onSend() {
        BluetoothDevice peer = selectedPeer();
        String text = input.getText().toString().trim();
        if (peer == null || text.isEmpty()) return;
        if (!Frame.fits(text)) {
            toast(R.string.err_too_long);
            return;
        }
        ChatMessage m = store.addOutgoing(peer.getAddress(), text);
        input.setText("");
        if (isConnectedTo(peer.getAddress())) transmit(m);
        refreshMessages();
        updateUi();
    }

    // ---- Delivery ----

    private void transmit(ChatMessage m) {
        if (link.send(Frame.message(UUID.fromString(m.id), m.text))) {
            store.markAttempt(m, System.currentTimeMillis());
        }
    }

    /** Sends unacknowledged messages for the connected peer; {@code all} ignores the retry interval. */
    private void resendPending(boolean all) {
        if (linkState != PeerLink.State.CONNECTED || linkPeer == null) return;
        long now = System.currentTimeMillis();
        boolean sent = false;
        for (ChatMessage m : store.pendingFor(linkPeer.getAddress())) {
            if (all || now - m.lastSentAt >= RETRY_INTERVAL_MS) {
                transmit(m);
                sent = true;
            }
        }
        if (sent) refreshMessages();
    }

    @Override
    public void onStateChanged(PeerLink.State state, BluetoothDevice peer) {
        linkState = state;
        linkPeer = peer;
        if (state == PeerLink.State.CONNECTED) resendPending(true);
        updateUi();
    }

    @Override
    public void onFrame(BluetoothDevice peer, Frame frame) {
        String address = peer.getAddress();
        if (frame.type == Frame.TYPE_MESSAGE) {
            // Persist first, then ACK. A retried ID is stored once and ACKed again.
            store.addIncoming(address, frame.id.toString(), frame.text);
            link.send(Frame.ack(frame.id));
        } else if (frame.type == Frame.TYPE_ACK) {
            store.markDelivered(address, frame.id.toString());
        }
        refreshMessages();
        updateUi();
    }

    @Override
    public void onLinkError(int messageRes) {
        toast(messageRes);
    }

    // ---- UI ----

    private void updateUi() {
        BluetoothDevice selected = selectedPeer();
        boolean idle = linkState == PeerLink.State.IDLE;
        boolean canStart = ready && idle && selected != null;
        listenButton.setEnabled(canStart);
        connectButton.setEnabled(canStart);
        disconnectButton.setEnabled(!idle);
        peerSpinner.setEnabled(idle);
        sendButton.setEnabled(ready && selected != null);

        if (ready) {
            String name = linkPeer == null ? "" : label(linkPeer);
            switch (linkState) {
                case LISTENING:
                    statusText.setText(getString(R.string.status_listening, name));
                    break;
                case CONNECTING:
                    statusText.setText(getString(R.string.status_connecting, name));
                    break;
                case CONNECTED:
                    statusText.setText(getString(R.string.status_connected, name));
                    break;
                default:
                    statusText.setText(paired.isEmpty() ? R.string.err_no_paired : R.string.status_idle);
            }
        }

        int pending = selected == null ? 0 : store.pendingFor(selected.getAddress()).size();
        pendingText.setVisibility(pending == 0 ? View.GONE : View.VISIBLE);
        pendingText.setText(getResources().getQuantityString(R.plurals.pending_count, pending, pending));
    }

    private void refreshMessages() {
        shown.clear();
        BluetoothDevice peer = selectedPeer();
        if (peer != null) shown.addAll(store.conversation(peer.getAddress()));
        messagesAdapter.notifyDataSetChanged();
    }

    private void bindMessage(View row, ChatMessage m) {
        TextView body = row.findViewById(android.R.id.text1);
        TextView meta = row.findViewById(android.R.id.text2);
        String time = timeFormat.format(new Date(m.createdAt));
        body.setText(m.text);
        switch (m.state) {
            case PENDING:
                meta.setText(getString(R.string.meta_pending, time, m.attempts));
                break;
            case DELIVERED:
                meta.setText(getString(R.string.meta_delivered, time));
                break;
            default:
                meta.setText(getString(R.string.meta_received, time));
        }
        int gravity = m.outgoing ? Gravity.END : Gravity.START;
        body.setGravity(gravity);
        meta.setGravity(gravity);
    }

    private BluetoothDevice selectedPeer() {
        int position = peerSpinner.getSelectedItemPosition();
        return position >= 0 && position < paired.size() ? paired.get(position) : null;
    }

    private boolean isConnectedTo(String address) {
        return linkState == PeerLink.State.CONNECTED && linkPeer != null
                && linkPeer.getAddress().equals(address);
    }

    private String label(BluetoothDevice device) {
        String name = device.getName();
        return name == null || name.isEmpty()
                ? device.getAddress()
                : getString(R.string.device_label, name, device.getAddress());
    }

    private void toast(int messageRes) {
        Toast.makeText(this, messageRes, Toast.LENGTH_LONG).show();
    }
}
