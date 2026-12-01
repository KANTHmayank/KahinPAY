package com.demo.upimesh;

import com.demo.upimesh.controller.ApiController;
import com.demo.upimesh.crypto.DigitalSignatureService;
import com.demo.upimesh.crypto.HybridCryptoService;
import com.demo.upimesh.crypto.ServerKeyHolder;
import com.demo.upimesh.model.MeshPacket;
import com.demo.upimesh.model.PaymentInstruction;
import com.demo.upimesh.model.AccountRepository;
import com.demo.upimesh.service.BridgeIngestionService;
import com.demo.upimesh.service.DemoService;
import com.demo.upimesh.service.IdempotencyService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import java.math.BigDecimal;
import java.security.KeyPair;
import java.util.UUID;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Concurrency, Cryptographic Integrity, and Authenticity test suite.
 */
@SpringBootTest
class IdempotencyConcurrencyTest {

    @Autowired private DemoService demoService;
    @Autowired private BridgeIngestionService bridge;
    @Autowired private IdempotencyService idempotency;
    @Autowired private AccountRepository accounts;
    @Autowired private HybridCryptoService crypto;
    @Autowired private ServerKeyHolder serverKey;
    @Autowired private DigitalSignatureService signatureService;
    @Autowired private ApiController apiController;

    @BeforeEach
    void clear() {
        apiController.meshReset();
    }

    @Test
    void singlePacketDeliveredByThreeBridgesSettlesExactlyOnce() throws Exception {
        // Capture starting balances
        BigDecimal aliceBefore = accounts.findById("alice@demo").orElseThrow().getBalance();
        BigDecimal bobBefore = accounts.findById("bob@demo").orElseThrow().getBalance();

        // One packet, but we'll deliver it from 3 "bridges" simultaneously
        MeshPacket packet = demoService.createPacket(
                "alice@demo", "bob@demo", new BigDecimal("100.00"), "1234", 5);

        ExecutorService pool = Executors.newFixedThreadPool(3);
        CountDownLatch start = new CountDownLatch(1);
        AtomicInteger settled = new AtomicInteger();
        AtomicInteger duplicates = new AtomicInteger();

        Future<?>[] futures = new Future[3];
        for (int i = 0; i < 3; i++) {
            final String node = "bridge-" + i;
            futures[i] = pool.submit(() -> {
                try {
                    start.await();
                    BridgeIngestionService.IngestResult r = bridge.ingest(packet, node, 3);
                    if ("SETTLED".equals(r.outcome())) settled.incrementAndGet();
                    else if ("DUPLICATE_DROPPED".equals(r.outcome())) duplicates.incrementAndGet();
                } catch (Exception e) { throw new RuntimeException(e); }
            });
        }

        start.countDown(); // release all 3 threads at once
        for (Future<?> f : futures) f.get(5, TimeUnit.SECONDS);
        pool.shutdown();

        assertEquals(1, settled.get(), "exactly one bridge should settle");
        assertEquals(2, duplicates.get(), "the other two should be duplicates");

        // Balance moved exactly once
        BigDecimal aliceAfter = accounts.findById("alice@demo").orElseThrow().getBalance();
        BigDecimal bobAfter = accounts.findById("bob@demo").orElseThrow().getBalance();
        assertEquals(aliceBefore.subtract(new BigDecimal("100.00")), aliceAfter);
        assertEquals(bobBefore.add(new BigDecimal("100.00")), bobAfter);
    }

    @Test
    void tamperedCiphertextIsRejected() throws Exception {
        MeshPacket packet = demoService.createPacket(
                "alice@demo", "bob@demo", new BigDecimal("50.00"), "1234", 5);

        // Flip a byte in the middle of the ciphertext
        char[] chars = packet.getCiphertext().toCharArray();
        chars[chars.length / 2] = chars[chars.length / 2] == 'A' ? 'B' : 'A';
        packet.setCiphertext(new String(chars));

        BridgeIngestionService.IngestResult r = bridge.ingest(packet, "bridge-x", 1);
        assertEquals("INVALID", r.outcome());
    }

    @Test
    void encryptDecryptRoundTrip() throws Exception {
        KeyPair kp = signatureService.generateKeyPair();
        String canonical = signatureService.canonicalPayload(
                "alice@demo", "bob@demo", new BigDecimal("123.45"), "nonce-1", 1700000000000L);
        String sig = signatureService.sign(canonical, kp.getPrivate());

        PaymentInstruction original = new PaymentInstruction(
                "alice@demo", "bob@demo", new BigDecimal("123.45"),
                "abcdef", "nonce-1", 1700000000000L, sig);

        String ct = crypto.encrypt(original, serverKey.getPublicKey());
        PaymentInstruction decrypted = crypto.decrypt(ct);

        assertEquals(original.getSenderVpa(), decrypted.getSenderVpa());
        assertEquals(original.getReceiverVpa(), decrypted.getReceiverVpa());
        assertEquals(0, original.getAmount().compareTo(decrypted.getAmount()));
        assertEquals(original.getNonce(), decrypted.getNonce());
        assertEquals(original.getSenderSignature(), decrypted.getSenderSignature());
        assertTrue(signatureService.verify(canonical, decrypted.getSenderSignature(), kp.getPublic()));
    }

    @Test
    void spoofedSenderPaymentIsRejectedWhenSignatureDoesNotMatchSenderKey() throws Exception {
        // Eve attempts to forge a payment instructing ₹500 from Alice to Eve,
        // but signs it with Eve's newly generated keypair instead of Alice's registered key.
        KeyPair attackerKeyPair = signatureService.generateKeyPair();

        String senderVpa = "alice@demo";
        String receiverVpa = "bob@demo";
        BigDecimal amount = new BigDecimal("500.00");
        String nonce = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();

        String canonical = signatureService.canonicalPayload(senderVpa, receiverVpa, amount, nonce, now);
        String forgedSignature = signatureService.sign(canonical, attackerKeyPair.getPrivate());

        PaymentInstruction forgedInstruction = new PaymentInstruction(
                senderVpa, receiverVpa, amount, "fakePinHash", nonce, now, forgedSignature);

        String ciphertext = crypto.encrypt(forgedInstruction, serverKey.getPublicKey());

        MeshPacket forgedPacket = new MeshPacket();
        forgedPacket.setPacketId(UUID.randomUUID().toString());
        forgedPacket.setTtl(5);
        forgedPacket.setCreatedAt(now);
        forgedPacket.setCiphertext(ciphertext);

        BridgeIngestionService.IngestResult result = bridge.ingest(forgedPacket, "bridge-mallory", 2);

        assertEquals("INVALID", result.outcome(), "Spoofed packet must be rejected");
        assertEquals("invalid_sender_signature", result.reason(), "Must fail with invalid signature reason");
    }

    @Test
    void missingSenderSignatureIsRejected() throws Exception {
        String senderVpa = "alice@demo";
        String receiverVpa = "bob@demo";
        BigDecimal amount = new BigDecimal("50.00");
        String nonce = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();

        PaymentInstruction unsignedInstruction = new PaymentInstruction(
                senderVpa, receiverVpa, amount, "pin", nonce, now, null);

        String ciphertext = crypto.encrypt(unsignedInstruction, serverKey.getPublicKey());

        MeshPacket unsignedPacket = new MeshPacket();
        unsignedPacket.setPacketId(UUID.randomUUID().toString());
        unsignedPacket.setTtl(5);
        unsignedPacket.setCreatedAt(now);
        unsignedPacket.setCiphertext(ciphertext);

        BridgeIngestionService.IngestResult result = bridge.ingest(unsignedPacket, "bridge-unsigned", 1);

        assertEquals("INVALID", result.outcome());
        assertEquals("missing_sender_signature", result.reason());
    }

    @Test
    void emptyOrInvalidPinIsRejectedBeforeCreatingPacket() {
        assertThrows(IllegalArgumentException.class, () ->
                demoService.createPacket("alice@demo", "bob@demo", new BigDecimal("50.00"), "", 5));
        assertThrows(IllegalArgumentException.class, () ->
                demoService.createPacket("alice@demo", "bob@demo", new BigDecimal("50.00"), null, 5));
        assertThrows(IllegalArgumentException.class, () ->
                demoService.createPacket("alice@demo", "bob@demo", new BigDecimal("50.00"), "12", 5));
        assertThrows(IllegalArgumentException.class, () ->
                demoService.createPacket("alice@demo", "bob@demo", new BigDecimal("50.00"), "abcd", 5));
    }

    @Test
    void packetWithMissingPinHashIsRejectedByBridge() throws Exception {
        String senderVpa = "alice@demo";
        String receiverVpa = "bob@demo";
        BigDecimal amount = new BigDecimal("50.00");
        String nonce = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();

        PaymentInstruction noPinInstruction = new PaymentInstruction(
                senderVpa, receiverVpa, amount, "", nonce, now, "sig");

        String ciphertext = crypto.encrypt(noPinInstruction, serverKey.getPublicKey());

        MeshPacket noPinPacket = new MeshPacket();
        noPinPacket.setPacketId(UUID.randomUUID().toString());
        noPinPacket.setTtl(5);
        noPinPacket.setCreatedAt(now);
        noPinPacket.setCiphertext(ciphertext);

        BridgeIngestionService.IngestResult result = bridge.ingest(noPinPacket, "bridge-nopin", 1);

        assertEquals("INVALID", result.outcome());
        assertEquals("missing_upi_pin", result.reason());
    }

    @Test
    @SuppressWarnings("unchecked")
    void demoReplayTriggersRealIdempotencyRejectionWithoutDebiting() throws Exception {
        BigDecimal aliceBefore = accounts.findById("alice@demo").orElseThrow().getBalance();
        BigDecimal bobBefore = accounts.findById("bob@demo").orElseThrow().getBalance();

        ApiController.DemoSendRequest req = new ApiController.DemoSendRequest();
        req.senderVpa = "alice@demo";
        req.receiverVpa = "bob@demo";
        req.amount = new BigDecimal("380.00");

        var response = apiController.demoReplay(req);
        assertEquals(200, response.getStatusCode().value());

        java.util.Map<String, Object> body = (java.util.Map<String, Object>) response.getBody();
        assertNotNull(body);
        assertEquals("DUPLICATE_DROPPED", body.get("outcome"));
        assertNotNull(body.get("packetHash"));
        assertEquals(0, body.get("hopCount"));

        assertEquals(aliceBefore, accounts.findById("alice@demo").orElseThrow().getBalance());
        assertEquals(bobBefore, accounts.findById("bob@demo").orElseThrow().getBalance());
    }

    @Test
    @SuppressWarnings("unchecked")
    void realTimeMeshReplayWithModifiedPacketIdStillDroppedByIdempotency() throws Exception {
        ApiController.DemoSendRequest req = new ApiController.DemoSendRequest();
        req.senderVpa = "alice@demo";
        req.receiverVpa = "bob@demo";
        req.amount = new BigDecimal("380.00");
        req.injectToMesh = true;

        var res = apiController.demoReplay(req);
        assertEquals(200, res.getStatusCode().value());
        java.util.Map<String, Object> body = (java.util.Map<String, Object>) res.getBody();
        assertNotNull(body);
        assertEquals("REPLAY_INJECTED_IN_MESH", body.get("status"));

        apiController.meshGossip();
        java.util.Map<String, Object> flush = apiController.meshFlush();
        var results = (java.util.List<java.util.Map<String, Object>>) flush.get("results");
        assertNotNull(results);
        assertTrue(results.stream().anyMatch(r -> "DUPLICATE_DROPPED".equals(r.get("outcome"))));
    }

    @Test
    void insufficientBalanceReturnsInvalidAndDoesNotDebit() throws Exception {
        BigDecimal daveBefore = accounts.findById("dave@demo").orElseThrow().getBalance();
        MeshPacket overLimit = demoService.createPacket(
                "dave@demo", "alice@demo", new BigDecimal("1380.00"), "1234", 5);

        BridgeIngestionService.IngestResult result = bridge.ingest(overLimit, "phone-bridge", 1);
        assertEquals("INVALID", result.outcome());
        assertEquals("insufficient_balance", result.reason());
        assertEquals(daveBefore, accounts.findById("dave@demo").orElseThrow().getBalance());
    }
}
