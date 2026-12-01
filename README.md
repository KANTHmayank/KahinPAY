# KahinPAY — Pay from anywhere.

> ⚡ **Live Demo Ready:** Deployed instantly on Vercel Edge with zero cold starts, and full enterprise Java 17 + Spring Boot + Redis backend for local/Docker runs.

A high-performance offline fintech payment engine demonstrating **offline UPI payments routed through a Bluetooth-style delay-tolerant mesh network**. You're in a basement or disaster zone with zero connectivity. You send your friend ₹500. Your phone cryptographically signs and encrypts the payment, broadcasts it to nearby phones via Bluetooth LE, and the packet hops device-to-device until *some* phone walks outside, gets 4G, and silently uploads it to this backend. The backend decrypts, verifies the sender's ECDSA signature, deduplicates via atomic idempotency (Redis/ConcurrentHashMap), and settles.

**KahinPAY** includes the **server-side banking engine**, the **4-screen Obsidian Cyber-Fintech UI (`Pay & Vault` → `BLE Mesh` → `Offline Ledger` → `Attack Lab`)**, plus a software simulator of the mesh and in-browser **Vercel Edge (`KahinSimEngine`)** fallback so you can demo the entire end-to-end flow on a single machine without physical Bluetooth hardware.

---

## Table of Contents

1. [What this demo proves](#what-this-demo-proves)
2. [How to run it](#how-to-run-it)
3. [The demo flow (step by step)](#the-demo-flow-step-by-step)
4. [Architecture](#architecture)
5. [The three hard problems and how they're solved](#the-three-hard-problems-and-how-theyre-solved)
6. [File-by-file walkthrough](#file-by-file-walkthrough)
7. [API reference](#api-reference)
8. [Tests](#tests)
9. [What's NOT real (and what would change for production)](#whats-not-real-and-what-would-change-for-production)
10. [Honest limitations of the concept](#honest-limitations-of-the-concept)

---

## What this demo proves

The system shows three things working end to end:

1. **A payment can travel from sender to backend through untrusted intermediaries** without any of them being able to read or tamper with it. (Hybrid RSA + AES-GCM encryption.)
2. **Even if the same payment reaches the backend simultaneously through multiple bridge nodes, it settles exactly once.** (Idempotency via atomic compare-and-set on the ciphertext hash.)
3. **A tampered or replayed packet is rejected** before it touches the ledger.

You'll see all three in the dashboard.

---

## How to run it

### Prerequisites

- **JDK 17 or newer** installed and on PATH (or `JAVA_HOME` set). Check with `java -version`.
- That's it. No database, no Redis, no Maven (the wrapper handles it). Just Java.

### Run on Windows

Open a terminal in the project folder and run:

```cmd
mvnw.cmd spring-boot:run
```

The first run downloads Maven (~10 MB) and all dependencies (~80 MB) — give it a couple of minutes. Subsequent runs start in a few seconds.

### Run on Mac/Linux

```bash
./mvnw spring-boot:run
```

### Open the dashboard

Once you see `Started UpiMeshApplication in X.XXX seconds`, open:

**http://localhost:8080**

You'll get a dark dashboard with everything you need to drive the demo.

### Stop the server

`Ctrl+C` in the terminal.

### Run the tests

```cmd
mvnw.cmd test
```

The interesting one is `IdempotencyConcurrencyTest` — it fires three threads delivering the same packet simultaneously and asserts that exactly one settles.

---

## The demo flow (step by step)

The dashboard guides you through a **4-screen workflow** (`1. Pay & Vault` → `2. BLE Mesh` → `3. Offline Ledger` → `4. Attack Lab`) with an **Offline BLE Mode ↔ Online 4G Mode** toggle in the bottom-left sidebar.

### Step 1 — Pay & Sign (`Pay & Vault`)

Choose sender (`alice@demo`, `bob@demo`, `carol@demo`, `dave@demo`), recipient, amount, and enter a 4-digit UPI PIN. Click **"Pay Securely (Offline)"**.

**What actually happens:**
- In **Offline BLE Mode**, `POST /api/demo/send` builds a `PaymentInstruction` with a UUID `nonce` and `signedAt` timestamp, signs it with the sender's **ECDSA `secp256r1`** private key, encrypts it with **RSA-2048 OAEP + AES-256-GCM**, and injects the `MeshPacket` (`TTL = 5`) onto `phone-alice` (`hasInternet = false`). The UI deducts the local reserve and advances to **BLE Mesh**.
- In **Online 4G Mode**, the packet is injected onto `phone-bridge` (`hasInternet = true`) and immediately flushed via `POST /api/mesh/flush` for instant 0-hop settlement in **Offline Ledger**.

### Step 2 — Run gossip rounds (`BLE Mesh`)

Click **"1. Gossip Round"** (`POST /api/mesh/gossip`).

Each round, devices holding a packet broadcast it to nearby peers over simulated BLE, decrementing `TTL` per hop and animating glowing packets across `Sender Phone → Relay Nodes → Online Bridge`.

### Step 3 — Bridge node walks outside (`BLE Mesh` → `Offline Ledger`)

Click **"2. Bridge Upload"** (`POST /api/mesh/flush`).

`phone-bridge` is the device with `hasInternet = true`. It POSTs every packet it holds to `/api/bridge/ingest`. The backend pipeline runs:
1. Hash the ciphertext (`SHA-256`).
2. Try to claim the hash via `IdempotencyService.claim()` (`Redis SETNX` or `ConcurrentHashMap` fallback).
3. Decrypt with the server's RSA-2048 private key + AES-256-GCM tag verification.
4. Verify freshness (`signedAt` within 24 hours), mandatory UPI PIN hash, and **ECDSA `secp256r1`** sender signature.
5. Run the debit/credit in a single `@Transactional` DB transaction (returning `insufficient_balance` if balance is too low).

The UI automatically advances to **Offline Ledger**, flipping the row from pulsing amber **`Gossiping`** to emerald **`Settled`**.

### Step 4 — Real-Time Attacks & Defense (`Attack Lab` + Inline Triggers)

You can launch attacks directly from **Pay & Vault**, **BLE Mesh**, or **Attack Lab**:
- **`⚡ Replay in Mesh` / `Race Replay in BLE Mesh` (`POST /api/demo/replay` with `injectToMesh: true`):** Clones a captured packet's ciphertext with a **new `packetId`** onto `Relay Node-1` (`stranger-1`), lets you race it through `1. Gossip Round` → `2. Bridge Upload`, and proves `Redis SETNX` catches it by ciphertext hash (`DUPLICATE_DROPPED`).
- **`⚔️ Spoof (Eve)` (`POST /api/demo/spoof`):** Injects a forged transaction claiming to be `alice@demo` signed with Eve's unauthorized key, rejected at `Bank Backend` with `invalid_sender_signature`.
- **`Simulate Replay Attack` + `Redis SETNX: ARMED` / `Vulnerable Demo: OFF` toggle:** Tests immediate replay protection against `/api/demo/replay` or compares against an unprotected baseline simulation.

To exercise concurrent duplicate-storm idempotency at the thread level:
```cmd
mvnw.cmd test -Dtest=IdempotencyConcurrencyTest#singlePacketDeliveredByThreeBridgesSettlesExactlyOnce
```

This test creates one packet, fires 3 threads at `BridgeIngestionService.ingest()` simultaneously, and verifies that exactly one settles, two are dropped as duplicates, and the sender is debited once.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         SENDER PHONE (offline)                          │
│  PaymentInstruction { sender, receiver, amount, pinHash, nonce, time }  │
│              │                                                          │
│              ▼ encrypt with server's RSA public key                     │
│   MeshPacket { packetId, ttl, createdAt, ciphertext }                   │
└──────────────────────────────────────┬──────────────────────────────────┘
                                       │ Bluetooth gossip
                                       ▼
        ┌─────────┐  hop   ┌─────────┐  hop   ┌─────────┐
        │stranger1│ ─────▶ │stranger2│ ─────▶ │ bridge  │ ◀── walks outside
        └─────────┘        └─────────┘        └────┬────┘     gets 4G
                                                   │
                                                   ▼ HTTPS POST
┌─────────────────────────────────────────────────────────────────────────┐
│                     SPRING BOOT BACKEND (this project)                  │
│                                                                         │
│  /api/bridge/ingest                                                     │
│       │                                                                 │
│       ▼                                                                 │
│  [1] hash ciphertext (SHA-256)                                          │
│       │                                                                 │
│       ▼                                                                 │
│  [2] IdempotencyService.claim(hash)  ◀── atomic putIfAbsent (≈ Redis    │
│       │                                  SETNX). Duplicates rejected    │
│       │                                  here, before any work.         │
│       ▼                                                                 │
│  [3] HybridCryptoService.decrypt(ciphertext)                            │
│       │       (RSA-OAEP unwraps AES key, AES-GCM decrypts payload       │
│       │        AND verifies the auth tag — tampering = exception)       │
│       ▼                                                                 │
│  [4] Freshness check: signedAt within last 24h                          │
│       │                                                                 │
│       ▼                                                                 │
│  [5] DigitalSignatureService.verify()                                   │
│       │       (ECDSA with secp256r1: verifies sender's signature        │
│       │        against registered public key — spoofing = rejected)     │
│       ▼                                                                 │
│  [6] SettlementService.settle()                                         │
│       @Transactional: debit sender, credit receiver, write ledger       │
│       @Version on Account = optimistic locking (defense in depth)       │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## The three hard problems and how they're solved

### Problem 1: Untrusted intermediates

A random stranger's phone is carrying your transaction. How do you stop them from reading the amount or changing it?

**Solution: Hybrid encryption (RSA-OAEP + AES-GCM).**

The sender encrypts the payload with the server's public key. Only the server holds the private key, so intermediates see opaque ciphertext.

But RSA can only encrypt small data (~245 bytes for a 2048-bit key), and our payload is JSON that could exceed that. So we use the standard hybrid pattern:

1. Generate a fresh AES-256 key for *this packet*.
2. Encrypt the JSON with **AES-256-GCM** (fast + authenticated).
3. Encrypt just the AES key with **RSA-OAEP**.
4. Concatenate: `[256 bytes RSA-encrypted AES key][12 bytes IV][AES ciphertext + 16-byte GCM tag]`.

**Why GCM specifically?** It's authenticated encryption. If an intermediate flips one bit anywhere in the ciphertext, decryption throws an exception — the GCM tag won't verify. The server cannot be tricked into processing tampered data.

This is the same scheme TLS uses. See `HybridCryptoService.java`.

### Problem 2: The duplicate-storm

Three bridge nodes hold the same packet. They all walk outside at the same instant. They all POST to `/api/bridge/ingest` within milliseconds of each other. If you naively process all three, the sender is debited ₹1500 instead of ₹500.

**Solution: Atomic compare-and-set on the ciphertext hash.**

The very first thing the server does on receiving a packet is compute `SHA-256(ciphertext)` and try to "claim" that hash:

```java
// IdempotencyService.java
Instant prev = seen.putIfAbsent(packetHash, now);
return prev == null;  // true = first claimer, false = duplicate
```

`ConcurrentHashMap.putIfAbsent` is atomic. Even if 100 threads call it at the exact same nanosecond, exactly one returns `null` (the first claimer) and the rest return the existing entry. Only the first claimer proceeds to decrypt and settle. The rest are short-circuited as `DUPLICATE_DROPPED`.

**Why hash the ciphertext, not the packetId or the cleartext?**
- `packetId` can be rewritten by a malicious intermediate. Two copies of the same payment could have different packetIds. Bad key.
- The cleartext requires decryption first. We want to dedupe *before* spending CPU on RSA.
- The ciphertext is authenticated by GCM, so any tampering is detectable on decrypt. Two legitimate deliveries of the same payment have byte-identical ciphertexts (AES is deterministic for a given key+IV+plaintext, and the same packet means the same key+IV+plaintext).

In production this `ConcurrentHashMap` becomes Redis: `SET key NX EX 86400`. Same semantics, distributed across replicas.

There's also a defense-in-depth fallback: `transactions.packet_hash` has a unique index. If the cache layer ever fails and two settlements somehow try to write the same hash, the database rejects the second one.

### Problem 3: Replay attacks

An attacker who captured a ciphertext weeks ago could replay it whenever convenient.

**Solution: Two layers.**

1. **Inside the encrypted payload**, the sender includes `signedAt` (epoch millis). The server rejects any packet older than 24 hours. The attacker can't change `signedAt` without breaking the GCM tag.
2. **Inside the encrypted payload**, the sender includes a **nonce** (UUID). Even if Alice legitimately sends Bob ₹100 twice, the nonces differ → ciphertexts differ → hashes differ → both settle. But a *replay* of one specific signed packet is byte-identical, so the idempotency cache catches it.

See `BridgeIngestionService.java` for the freshness check.

### Problem 4: Transaction Spoofing vs Confidentiality

Encryption ensures privacy from intermediaries, but the bank's RSA public key is public! What stops an attacker (Eve) from crafting a forged transaction saying *"Alice pays Eve ₹500"*, encrypting it with the bank's public key, and broadcasting it?

**Solution: ECDSA Digital Signatures (NIST P-256 / secp256r1).**

Before encryption, the sender's device signs the canonical transaction data (`senderVpa|receiverVpa|amount|nonce|signedAt`) using their private key stored securely in hardware (simulating Android Keystore / Apple Secure Enclave).

The bank server looks up Alice's registered public key and verifies `Signature.verify(AlicePublicKey, canonicalData, signature)`. If Eve tries to forge a payment or tamper with the instruction, the signature verification fails and the packet is immediately rejected with `invalid_sender_signature`.

See `DigitalSignatureService.java` and `BridgeIngestionService.java`.

---

## Distributed Deployment with Redis & Docker

The system features an active-fallback architecture (`upi.mesh.idempotency.use-redis=true` by default in `application.properties`):
1. **Distributed Redis Mode (Default when Docker is running):** Spin up Redis via Docker Compose:
   ```bash
   docker compose up -d
   ```
   Idempotency claims use atomic Redis `SETNX` commands with a 24-hour TTL, coordinated across backend instances. Inspect keys in real time at **http://localhost:8081** (Redis Commander).
2. **Zero-Setup Fallback Mode:** If Redis is not running on `localhost:6379` (or if `upi.mesh.idempotency.use-redis=false`), `IdempotencyService` automatically fails over to JVM-local `ConcurrentHashMap.putIfAbsent`.
3. **Vercel Static Edge Mode:** Root `index.html`, `styles.css`, `app.js`, and `vercel.json` automatically activate `KahinSimEngine` in the browser when no `/api/*` backend is present.

## File-by-file walkthrough

```
upi-offline-mesh/
├── pom.xml                                  Maven build, Spring Boot 3.3.5, Java 17
├── mvnw, mvnw.cmd                           Maven wrapper (no install needed)
├── Dockerfile                               Multi-stage production Spring Boot build
├── docker-compose.yml                       Redis 7 + Redis Commander
├── vercel.json                              Static Vercel deployment config
├── index.html, styles.css, app.js           Root static frontend (Vercel Edge fallback)
├── README.md                                this file
└── src/main/
    ├── resources/
    │   ├── application.properties           H2 (DB_CLOSE_DELAY=-1), Redis SETNX, TTLs
    │   ├── static/                          Mirrored index.html, styles.css, app.js
    │   └── templates/dashboard.html         4-screen Obsidian Cyber-Fintech UI
    └── java/com/demo/upimesh/
        ├── UpiMeshApplication.java          Spring Boot main class
        │
        ├── model/                           ── Domain layer
        │   ├── Account.java                 JPA entity. @Version = optimistic lock
        │   ├── AccountRepository.java       Spring Data JPA
        │   ├── Transaction.java             Settled/rejected ledger. unique idx on packetHash
        │   ├── TransactionRepository.java   Spring Data JPA
        │   ├── MeshPacket.java              Wire format. Outer fields readable, ciphertext opaque
        │   └── PaymentInstruction.java      Decrypted payload (sender/receiver/amount/nonce/time/sig)
        │
        ├── crypto/                          ── Cryptography layer
        │   ├── ServerKeyHolder.java         Generates RSA-2048 keypair on startup
        │   ├── HybridCryptoService.java     RSA-OAEP + AES-256-GCM encrypt/decrypt + ciphertext hash
        │   └── DigitalSignatureService.java ECDSA NIST P-256 (secp256r1) sign & verify
        │
        ├── service/                         ── Business logic
        │   ├── DemoService.java             Seeds accounts with ECDSA keys, simulates sender phone
        │   ├── VirtualDevice.java           One simulated phone in the mesh
        │   ├── MeshSimulatorService.java    Gossip protocol across virtual devices
        │   ├── IdempotencyService.java      Redis SETNX with ConcurrentHashMap active fallback
        │   ├── SettlementService.java       @Transactional debit + credit + ledger insert
        │   └── BridgeIngestionService.java  THE pipeline: hash → claim → decrypt → freshness → PIN → ECDSA → settle
        │
        ├── controller/                      ── HTTP layer
        │   ├── ApiController.java           All REST endpoints (including /demo/replay & /demo/spoof)
        │   └── DashboardController.java     Serves the dashboard HTML at /
        │
        └── config/
            └── AppConfig.java               @EnableScheduling for cache eviction

src/test/java/com/demo/upimesh/
└── IdempotencyConcurrencyTest.java          10 integration/concurrency/crypto/replay tests
```

---

## API reference

| Method | Path | What it does |
|---|---|---|
| GET | `/` | Dashboard HTML |
| GET | `/api/server-key` | Server's RSA public key (base64) |
| GET | `/api/accounts` | All accounts and balances |
| GET | `/api/transactions` | Last 20 transactions |
| GET | `/api/mesh/state` | Current state of every virtual device |
| POST | `/api/demo/send` | Simulate sender phone — sign + encrypt + inject packet |
| POST | `/api/demo/replay` | Replay captured packet (instant `DUPLICATE_DROPPED` or `injectToMesh: true` mesh race) |
| POST | `/api/demo/spoof` | Inject forged ECDSA signature packet (Eve) into mesh |
| POST | `/api/mesh/gossip` | Run one round of gossip across the mesh |
| POST | `/api/mesh/flush` | Bridges with internet upload to backend (parallel) |
| POST | `/api/mesh/reset` | Clear mesh + idempotency cache |
| POST | `/api/bridge/ingest` | **The production endpoint.** Real bridges POST here |
| GET | `/h2-console` | Browse the in-memory database |

H2 console login: JDBC URL `jdbc:h2:mem:upimesh`, username `sa`, no password.

### Request format for `/api/bridge/ingest`

```http
POST /api/bridge/ingest
Content-Type: application/json
X-Bridge-Node-Id: phone-bridge-42
X-Hop-Count: 3

{
  "packetId": "550e8400-e29b-41d4-a716-446655440000",
  "ttl": 2,
  "createdAt": 1730000000000,
  "ciphertext": "base64-encoded-RSA-and-AES-blob"
}
```

Response:
```json
{
  "outcome": "SETTLED",                     // or "DUPLICATE_DROPPED" or "INVALID"
  "packetHash": "a3f8c9...",
  "reason": null,                            // populated on INVALID
  "transactionId": 42                        // populated on SETTLED
}
```

---

## Tests

Run all tests:
```
mvnw.cmd test
```

The **10 included tests** in `IdempotencyConcurrencyTest`:

- **`singlePacketDeliveredByThreeBridgesSettlesExactlyOnce`** — Three threads, one packet, simultaneous delivery. Asserts exactly one `SETTLED`, two `DUPLICATE_DROPPED`, and that the sender's balance changed once.
- **`tamperedCiphertextIsRejected`** — Flips a byte in ciphertext and verifies `INVALID`.
- **`encryptDecryptRoundTrip`** — Sanity-check that hybrid RSA+AES encryption and ECDSA signing are symmetric.
- **`spoofedSenderPaymentIsRejectedWhenSignatureDoesNotMatchSenderKey`** — Verifies Eve's forged ECDSA signature returns `INVALID` (`invalid_sender_signature`).
- **`missingSenderSignatureIsRejected`** — Verifies unsigned packets return `INVALID` (`missing_sender_signature`).
- **`emptyOrInvalidPinIsRejectedBeforeCreatingPacket`** — Enforces mandatory 4-digit UPI PIN before packet creation.
- **`packetWithMissingPinHashIsRejectedByBridge`** — Verifies bridge rejects missing PIN hash (`missing_upi_pin`).
- **`demoReplayTriggersRealIdempotencyRejectionWithoutDebiting`** — Verifies `/api/demo/replay` hits `IdempotencyService` (`DUPLICATE_DROPPED`) without debiting balances.
- **`realTimeMeshReplayWithModifiedPacketIdStillDroppedByIdempotency`** — Verifies cloned ciphertext with a rewritten `packetId` injected into mesh is still dropped by `IdempotencyService` after gossip + flush.
- **`insufficientBalanceReturnsInvalidAndDoesNotDebit`** — Verifies over-balance transfers return `INVALID` (`insufficient_balance`) without debiting.

---

## What's NOT real (and what would change for production)

This is a teaching demo. To make it production-grade you'd swap these things:

| What's in the demo | What it would be in production |
|---|---|
| H2 in-memory DB | PostgreSQL / MySQL with replicas |
| `ConcurrentHashMap` for idempotency | Redis with `SET NX EX` |
| RSA keypair regenerated on every startup | Private key in HSM (AWS KMS, HashiCorp Vault). Public key cached on devices. |
| Server-side `DemoService.createPacket()` | Same code running on Android, in a Kotlin port |
| Software-simulated mesh (`MeshSimulatorService`) | Real BLE GATT or Wi-Fi Direct between phones |
| One settlement service that owns the ledger | Integration with NPCI / a real bank core |
| No auth on `/api/bridge/ingest` | Mutual TLS or signed bridge-node certificates |
| In-memory accounts seeded on startup | Real KYC'd users, real VPAs, real PIN verification against the bank |
| H2 console exposed | Disabled |
| No rate limiting | Per-bridge-node rate limit, per-sender velocity check |
| Logs to console | Structured logs to a SIEM, alerts on `INVALID` spikes |

The cryptography and idempotency code is essentially production-shaped. The infrastructure around it is what changes.

---

## Honest limitations of the concept

I want this README to be useful to you when someone reviews the project, so let's be straight about what this design **does not** solve. These are not implementation bugs — they're inherent to "no internet, anywhere in the chain":

1. **The receiver has no way to verify the sender has the funds.** When sender hands receiver a phone showing "₹500 sent," it's an IOU, not a settled payment. If the sender's account is empty when the packet finally reaches the backend, the settlement will be `REJECTED` and the receiver is out ₹500 with no recourse. *This is why real offline UPI (UPI Lite) uses a pre-funded hardware-backed wallet* — to give cryptographic proof of available funds offline.
2. **A malicious sender can double-spend offline.** With ₹500 in their account, they could send a packet to Bob in basement A, walk to basement B, and send another ₹500 to Carol. Whichever packet hits the backend first wins; the other gets `REJECTED`. Same root cause as #1.
3. **Bluetooth in real life is hard.** Background BLE on Android is heavily throttled since Android 8. iOS peripheral mode is locked down. Two strangers' phones reliably forming a GATT connection while the apps aren't actively open is genuinely difficult and a lot of energy. This demo skips that problem entirely by simulating the mesh.
4. **Privacy / liability.** A stranger carries your encrypted transaction packet on their phone. They can't read it, but its existence is metadata. In a real deployment you'd want to think about regulatory disclosures and what happens if a device is seized.

For a college / portfolio project: name the concept honestly as **"mesh-routed deferred settlement"** rather than "real-time offline UPI," and you'll have a much stronger pitch. The cryptography and idempotency work here is real engineering and worth showing off.

---

## Troubleshooting

**`java: command not found`** — Install JDK 17+. On Windows, `winget install EclipseAdoptium.Temurin.17.JDK` or download from adoptium.net.

**Port 8080 already in use** — Change `server.port` in `application.properties`.

**First `mvnw.cmd` run hangs for a long time** — It's downloading Maven (~10 MB) then dependencies (~80 MB). Give it 2–3 minutes on a normal connection. After that, startup is ~5 seconds.

**`mvnw.cmd : The term 'mvnw.cmd' is not recognized`** — On PowerShell you need to prefix with `.\`: `.\mvnw.cmd spring-boot:run`.

**Tests fail intermittently** — The concurrency test is timing-sensitive. If it ever flakes, run it 3x; if it consistently fails on your hardware, file the actual failure output.

---

## License

Demo code, no license. Use it however you want for learning.
