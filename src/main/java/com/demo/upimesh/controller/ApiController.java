package com.demo.upimesh.controller;

import com.demo.upimesh.crypto.ServerKeyHolder;
import com.demo.upimesh.model.*;
import com.demo.upimesh.service.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Public REST surface.
 *
 * The endpoints split into three groups:
 *   /api/server-key      → so simulated senders can fetch the server's public key
 *   /api/mesh/*          → simulator endpoints (inject, gossip, flush)
 *   /api/bridge/ingest   → THE real production endpoint a real bridge node would hit
 *   /api/accounts, /api/transactions → for the dashboard
 */
@RestController
@RequestMapping("/api")
public class ApiController {

    @Autowired private ServerKeyHolder serverKey;
    @Autowired private DemoService demo;
    @Autowired private MeshSimulatorService mesh;
    @Autowired private BridgeIngestionService bridge;
    @Autowired private AccountRepository accountRepo;
    @Autowired private TransactionRepository txRepo;
    @Autowired private IdempotencyService idempotency;
    @Autowired private com.demo.upimesh.crypto.DigitalSignatureService signatureService;
    @Autowired private com.demo.upimesh.crypto.HybridCryptoService crypto;

    private volatile MeshPacket lastSettledPacket;
    private final Map<String, PacketMeta> packetMetaById = new ConcurrentHashMap<>();

    private record PacketMeta(String senderVpa, String receiverVpa, BigDecimal amount) {}

    // ------------------------------------------------------------------ key

    @GetMapping("/server-key")
    public Map<String, String> getServerPublicKey() {
        return Map.of(
                "publicKey", serverKey.getPublicKeyBase64(),
                "algorithm", "RSA-2048 / OAEP-SHA256",
                "hybridScheme", "RSA-OAEP encrypts an AES-256-GCM session key"
        );
    }

    // ---------------------------------------------------------------- demo

    /**
     * Demo helper: build a packet on the server (simulating a sender phone)
     * and inject it into the mesh at the given device.
     */
    @PostMapping("/demo/send")
    public ResponseEntity<?> demoSend(@RequestBody DemoSendRequest req) throws Exception {
        if (req.pin == null || !req.pin.trim().matches("\\d{4}")) {
            return ResponseEntity.badRequest().body(Map.of(
                    "error", "invalid_pin",
                    "message", "4-digit UPI PIN is mandatory to encrypt and sign payment."
            ));
        }
        if (req.amount == null || req.amount.signum() <= 0) {
            return ResponseEntity.badRequest().body(Map.of(
                    "error", "invalid_amount",
                    "message", "Amount must be greater than zero."
            ));
        }

        MeshPacket packet = demo.createPacket(
                req.senderVpa, req.receiverVpa, req.amount, req.pin.trim(),
                req.ttl == null ? 5 : req.ttl);

        String startDevice = req.startDevice == null ? "phone-alice" : req.startDevice;
        packetMetaById.put(packet.getPacketId(), new PacketMeta(req.senderVpa, req.receiverVpa, req.amount));
        mesh.inject(startDevice, packet);

        return ResponseEntity.ok(Map.of(
                "packetId", packet.getPacketId(),
                "ciphertextPreview", packet.getCiphertext().substring(0, 64) + "...",
                "ttl", packet.getTtl(),
                "injectedAt", startDevice
        ));
    }

    /**
     * Demo helper: simulate a replay attack by re-submitting a previously claimed
     * MeshPacket through the real BridgeIngestionService -> IdempotencyService gate.
     */
    @PostMapping("/demo/replay")
    public ResponseEntity<?> demoReplay(@RequestBody(required = false) DemoSendRequest req) throws Exception {
        MeshPacket replayPacket = this.lastSettledPacket;
        PacketMeta meta = replayPacket != null ? packetMetaById.get(replayPacket.getPacketId()) : null;

        if (replayPacket == null) {
            String sender = (req != null && req.senderVpa != null && !req.senderVpa.isBlank())
                    ? req.senderVpa : "alice@demo";
            String receiver = (req != null && req.receiverVpa != null && !req.receiverVpa.isBlank())
                    ? req.receiverVpa : "bob@demo";
            if (sender.equals(receiver)) {
                receiver = "bob@demo".equals(sender) ? "carol@demo" : "bob@demo";
            }
            BigDecimal amount = (req != null && req.amount != null && req.amount.signum() > 0)
                    ? req.amount : new BigDecimal("380.00");

            replayPacket = demo.createPacket(sender, receiver, amount, "1234", 5);
            String originalHash = crypto.hashCiphertext(replayPacket.getCiphertext());
            idempotency.claim(originalHash);
            meta = new PacketMeta(sender, receiver, amount);
            packetMetaById.put(replayPacket.getPacketId(), meta);
        }

        String idempMode = idempotency.isUsingRedis()
                ? "Redis (Distributed SETNX)" : "In-Memory (ConcurrentHashMap)";
        String packetHash = crypto.hashCiphertext(replayPacket.getCiphertext());
        String shortHash = packetHash != null && packetHash.length() >= 8 ? packetHash.substring(0, 8) : packetHash;

        if (req != null && Boolean.TRUE.equals(req.injectToMesh)) {
            MeshPacket cloned = new MeshPacket();
            cloned.setPacketId(UUID.randomUUID().toString());
            cloned.setTtl(req.ttl == null ? 5 : req.ttl);
            cloned.setCreatedAt(Instant.now().toEpochMilli());
            cloned.setCiphertext(replayPacket.getCiphertext());

            String startDevice = (req.startDevice != null && !req.startDevice.isBlank())
                    ? req.startDevice : "phone-stranger1";
            if (meta != null) {
                packetMetaById.put(cloned.getPacketId(), meta);
            }
            mesh.inject(startDevice, cloned);

            Map<String, Object> body = new LinkedHashMap<>();
            body.put("packetId", cloned.getPacketId());
            body.put("shortPacketId", cloned.getPacketId().substring(0, 8));
            body.put("packetHash", packetHash);
            body.put("shortHash", shortHash);
            body.put("injectedAt", startDevice);
            body.put("status", "REPLAY_INJECTED_IN_MESH");
            body.put("idempotencyMode", idempMode);
            body.put("cacheSize", idempotency.size());
            body.put("senderVpa", meta != null ? meta.senderVpa() : "alice@demo");
            body.put("receiverVpa", meta != null ? meta.receiverVpa() : "bob@demo");
            body.put("amount", meta != null ? meta.amount() : new BigDecimal("380.00"));
            body.put("checkedAt", Instant.now().toString());
            return ResponseEntity.ok(body);
        }

        BridgeIngestionService.IngestResult r = bridge.ingest(replayPacket, "adversary-replay", 0);

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("packetId", replayPacket.getPacketId());
        body.put("shortPacketId", replayPacket.getPacketId().substring(0, 8));
        body.put("packetHash", r.packetHash());
        body.put("shortHash", r.packetHash() != null && r.packetHash().length() >= 8
                ? r.packetHash().substring(0, 8) : r.packetHash());
        body.put("outcome", r.outcome());
        body.put("reason", r.reason() != null ? r.reason() : "duplicate_idempotency_hit");
        body.put("idempotencyMode", idempMode);
        body.put("cacheSize", idempotency.size());
        body.put("hopCount", 0);
        body.put("senderVpa", meta != null ? meta.senderVpa() : "alice@demo");
        body.put("receiverVpa", meta != null ? meta.receiverVpa() : "bob@demo");
        body.put("amount", meta != null ? meta.amount() : new BigDecimal("380.00"));
        body.put("checkedAt", Instant.now().toString());
        return ResponseEntity.ok(body);
    }

    /**
     * Demo helper: simulate an adversary attempting to forge a transaction
     * claiming to be Alice, but signed with an attacker's unauthorized private key.
     */
    @PostMapping("/demo/spoof")
    public ResponseEntity<?> demoSpoof(@RequestBody DemoSendRequest req) throws Exception {
        java.security.KeyPair attackerKey = signatureService.generateKeyPair();
        String nonce = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();

        String canonical = signatureService.canonicalPayload(
                req.senderVpa, req.receiverVpa, req.amount, nonce, now);
        String fakeSig = signatureService.sign(canonical, attackerKey.getPrivate());

        PaymentInstruction instruction = new PaymentInstruction(
                req.senderVpa, req.receiverVpa, req.amount, "attackerPinHash", nonce, now, fakeSig);

        String ciphertext = crypto.encrypt(instruction, serverKey.getPublicKey());

        MeshPacket packet = new MeshPacket();
        packet.setPacketId(UUID.randomUUID().toString());
        packet.setTtl(req.ttl == null ? 5 : req.ttl);
        packet.setCreatedAt(now);
        packet.setCiphertext(ciphertext);

        String startDevice = req.startDevice == null ? "phone-stranger1" : req.startDevice;
        mesh.inject(startDevice, packet);

        return ResponseEntity.ok(Map.of(
                "packetId", packet.getPacketId(),
                "ciphertextPreview", packet.getCiphertext().substring(0, 64) + "...",
                "injectedAt", startDevice,
                "status", "SPOOFED_PACKET_INJECTED"
        ));
    }

    public static class DemoSendRequest {
        public String senderVpa;
        public String receiverVpa;
        public BigDecimal amount;
        public String pin;
        public Integer ttl;
        public String startDevice;
        public Boolean injectToMesh;
    }

    // -------------------------------------------------------------- mesh sim

    @GetMapping("/mesh/state")
    public Map<String, Object> meshState() {
        List<Map<String, Object>> deviceData = new ArrayList<>();
        for (VirtualDevice d : mesh.getDevices()) {
            deviceData.add(Map.of(
                    "deviceId", d.getDeviceId(),
                    "hasInternet", d.hasInternet(),
                    "packetCount", d.packetCount(),
                    "packetIds", d.getHeldPackets().stream()
                            .map(p -> p.getPacketId().substring(0, 8))
                            .toList()
            ));
        }
        return Map.of(
                "devices", deviceData,
                "idempotencyCacheSize", idempotency.size(),
                "idempotencyMode", idempotency.isUsingRedis() ? "Redis (Distributed SETNX)" : "In-Memory (ConcurrentHashMap)",
                "signatureAlgorithm", "ECDSA (NIST P-256 / SHA256withECDSA)"
        );
    }

    @PostMapping("/mesh/gossip")
    public Map<String, Object> meshGossip() {
        MeshSimulatorService.GossipResult r = mesh.gossipOnce();
        return Map.of(
                "transfers", r.transfers(),
                "deviceCounts", r.deviceCounts()
        );
    }

    /**
     * "All bridge nodes simultaneously walk outside and get 4G."
     * They all upload everything they hold to /api/bridge/ingest.
     *
     * THIS is the moment the duplicate-storm idempotency case is tested:
     * if multiple bridge nodes hold the same packet, the server gets multiple
     * concurrent POSTs of the same ciphertext, and only one should settle.
     */
    @PostMapping("/mesh/flush")
    public Map<String, Object> meshFlush() {
        List<MeshSimulatorService.BridgeUpload> uploads = mesh.collectBridgeUploads();

        List<Map<String, Object>> results = new ArrayList<>();
        // Upload them in parallel to actually exercise concurrent idempotency.
        uploads.parallelStream().forEach(up -> {
            BridgeIngestionService.IngestResult r =
                    bridge.ingest(up.packet(), up.bridgeNodeId(), 5 - up.packet().getTtl());
            synchronized (results) {
                if ("SETTLED".equals(r.outcome())) {
                    this.lastSettledPacket = up.packet();
                }
                results.add(Map.of(
                        "bridgeNode", up.bridgeNodeId(),
                        "packetId", up.packet().getPacketId().substring(0, 8),
                        "outcome", r.outcome(),
                        "reason", r.reason() == null ? "" : r.reason(),
                        "transactionId", r.transactionId() == null ? -1 : r.transactionId()
                ));
            }
        });

        return Map.of(
                "uploadsAttempted", uploads.size(),
                "results", results
        );
    }

    @PostMapping("/mesh/reset")
    public Map<String, Object> meshReset() {
        mesh.resetMesh();
        idempotency.clear();
        this.lastSettledPacket = null;
        packetMetaById.clear();
        return Map.of("status", "mesh and idempotency cache cleared");
    }

    // -------------------------------------------------------------- bridge

    /**
     * THE PRODUCTION ENDPOINT.
     * In a real deployment, the Android app's bridge logic POSTs here whenever
     * the device has internet and is holding mesh packets.
     */
    @PostMapping("/bridge/ingest")
    public ResponseEntity<?> ingest(
            @RequestBody MeshPacket packet,
            @RequestHeader(value = "X-Bridge-Node-Id", defaultValue = "unknown") String bridgeNodeId,
            @RequestHeader(value = "X-Hop-Count", defaultValue = "0") int hopCount) {

        BridgeIngestionService.IngestResult r = bridge.ingest(packet, bridgeNodeId, hopCount);
        if ("SETTLED".equals(r.outcome())) {
            this.lastSettledPacket = packet;
        }
        return ResponseEntity.ok(r);
    }

    // ------------------------------------------------------------- accounts

    @GetMapping("/accounts")
    public List<Account> listAccounts() {
        return accountRepo.findAll();
    }

    @GetMapping("/transactions")
    public List<Transaction> listTransactions() {
        return txRepo.findTop20ByOrderByIdDesc();
    }
}
