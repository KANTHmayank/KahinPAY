/**
 * KahinPAY — Offline Mesh UPI Engine (Dual-Mode: Spring Boot + Vercel Edge)
 * Guided 4-Screen Workflow: Pay & Vault -> BLE Mesh -> Offline Ledger -> Attack Lab
 * Preserves 100% of backend REST endpoints, cryptographic flows, and KahinSimEngine.
 */

// ==========================================================================
// Application State
// ==========================================================================

let activeScreen = 'pay-vault';
const completedSteps = new Set();

let latestDeviceState = [];
let latestAccounts = [];
let latestTransactions = [];
let pendingPackets = [];
let blockedEvents = [];
let recentlySettledTxIds = new Set();
let threatPacketMeta = new Map(); // shortId -> { kind: 'replay'|'spoof', amount, senderVpa, receiverVpa, shortHash }

let isOnlineMode = false;
let isDefenseArmed = true; // true = Real Redis SETNX + ECDSA; false = Unprotected Demo Comparison
let isSimulationMode = false;
let lastRenderedBalance = null;
let balanceAnimFrame = null;
let autoAdvanceTimer = null;

const OFFLINE_QUOTA_DEFAULT = 5000;
const SCREEN_ORDER = ['pay-vault', 'ble-mesh', 'offline-ledger', 'attack-lab'];

const ACCOUNT_LABELS = {
    'alice@demo': { name: 'Alice', hop: 'Origin', avatarClass: 'kp-avatar-emerald', initial: 'A' },
    'bob@demo':   { name: 'Bob',   hop: 'Nearby', avatarClass: 'kp-avatar-emerald', initial: 'B' },
    'carol@demo': { name: 'Carol', hop: '1 Hop',  avatarClass: 'kp-avatar-cyan',    initial: 'C' },
    'dave@demo':  { name: 'Dave',  hop: '2 Hops', avatarClass: 'kp-avatar-amber',   initial: 'D' }
};

// ==========================================================================
// Formatting & UI Utilities
// ==========================================================================

function formatINR(value) {
    const num = Number.isFinite(Number(value)) ? Number(value) : 0;
    return num.toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
}

function formatTime(input) {
    const d = input ? new Date(input) : new Date();
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function formatLedgerDate(input) {
    const d = input ? new Date(input) : new Date();
    const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    return `Today, ${hm}`;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    const variant = ['success', 'error', 'warning'].includes(type) ? type : 'info';
    toast.className = `kp-toast kp-toast-${variant}`;
    toast.innerHTML = `
        <span class="kp-toast-dot" aria-hidden="true"></span>
        <span>${escapeHtml(message)}</span>
    `;
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.animation = 'kpToastOut 240ms cubic-bezier(0.22, 1, 0.36, 1) forwards';
        setTimeout(() => toast.remove(), 250);
    }, 3400);
}

function appendTerminalLog(message, tone = 'muted') {
    const term = document.getElementById('terminalLog');
    if (!term) return;

    const line = document.createElement('div');
    const cls = tone === 'amber' ? 'kp-log-amber'
        : tone === 'red' ? 'kp-log-red'
        : tone === 'emerald' ? 'kp-log-emerald'
        : 'kp-log-muted';
    line.className = `kp-log-entry ${cls}`;
    line.textContent = `[${formatTime()}] ${message}`;
    term.appendChild(line);

    while (term.children.length > 24) {
        term.removeChild(term.firstChild);
    }
    term.scrollTop = term.scrollHeight;
}

function log(msg) {
    const lower = String(msg).toLowerCase();
    const tone = lower.includes('reject') || lower.includes('blocked') || lower.includes('exploit') || lower.includes('neutralized')
        ? 'red'
        : lower.includes('duplicate') || lower.includes('gossip') || lower.includes('threat')
        ? 'amber'
        : lower.includes('settled') || lower.includes('signed')
        ? 'emerald'
        : 'muted';
    appendTerminalLog(msg, tone);
}

function copyKey(fullKey) {
    if (!fullKey) return;
    navigator.clipboard.writeText(fullKey).then(() => {
        showToast('ECDSA secp256r1 public key copied to clipboard', 'success');
    }).catch(() => {
        showToast('Failed to copy public key', 'error');
    });
}

function copyActiveSenderKey() {
    const senderVpa = document.getElementById('senderVpa')?.value || 'alice@demo';
    const acc = latestAccounts.find(a => a.vpa === senderVpa);
    if (acc && acc.publicKey) {
        copyKey(acc.publicKey);
    } else {
        showToast('Active sender public key is still loading', 'warning');
    }
}

// ==========================================================================
// Multi-Screen Navigation & Guided Workflow Progression
// ==========================================================================

function switchScreen(screenId, { cancelAutoAdvance = true } = {}) {
    if (!SCREEN_ORDER.includes(screenId)) return;
    if (cancelAutoAdvance && autoAdvanceTimer) {
        clearTimeout(autoAdvanceTimer);
        autoAdvanceTimer = null;
    }

    activeScreen = screenId;

    document.querySelectorAll('.kp-screen-view').forEach(sec => {
        sec.classList.toggle('active', sec.id === screenId);
    });

    document.querySelectorAll('.kp-nav-link, .kp-mobile-link').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-screen') === screenId);
    });

    document.querySelectorAll('.kp-step-pill').forEach(pill => {
        const step = pill.getAttribute('data-step');
        pill.classList.toggle('active', step === screenId);
        pill.classList.toggle('completed', completedSteps.has(step));
    });

    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function scheduleScreenAdvance(targetScreen, delayMs) {
    if (autoAdvanceTimer) clearTimeout(autoAdvanceTimer);
    autoAdvanceTimer = setTimeout(() => {
        autoAdvanceTimer = null;
        switchScreen(targetScreen, { cancelAutoAdvance: false });
    }, delayMs);
}

function updateSidebarBadges() {
    const meshBadge = document.getElementById('navBadgeMesh');
    const ledgerBadge = document.getElementById('navBadgeLedger');
    const attackBadge = document.getElementById('navBadgeAttack');

    const totalMeshPkts = latestDeviceState.reduce((sum, d) => sum + (d.packetCount || 0), 0);
    const activeThreatCount = threatPacketMeta.size;

    if (meshBadge) {
        if (activeThreatCount > 0) {
            meshBadge.textContent = `${activeThreatCount} threat`;
            meshBadge.className = 'kp-nav-badge has-threat';
        } else if (totalMeshPkts > 0) {
            meshBadge.textContent = `${pendingPackets.filter(p => p.status === 'GOSSIPING').length || 1} pkt`;
            meshBadge.className = 'kp-nav-badge has-activity';
        } else {
            meshBadge.textContent = '02';
            meshBadge.className = 'kp-nav-badge';
        }
    }

    const totalLedger = pendingPackets.length + blockedEvents.length + latestTransactions.length;
    if (ledgerBadge) {
        if (totalLedger > 0) {
            ledgerBadge.textContent = String(totalLedger);
            ledgerBadge.className = 'kp-nav-badge has-activity';
        } else {
            ledgerBadge.textContent = '03';
            ledgerBadge.className = 'kp-nav-badge';
        }
    }

    if (attackBadge) {
        if (blockedEvents.length > 0 || !isDefenseArmed) {
            attackBadge.textContent = !isDefenseArmed ? 'DEMO' : `${blockedEvents.length}`;
            attackBadge.className = 'kp-nav-badge has-threat';
        } else {
            attackBadge.textContent = '04';
            attackBadge.className = 'kp-nav-badge';
        }
    }
}

function showMeshNotice(message, variant = 'threat') {
    const box = document.getElementById('meshThreatNotice');
    const text = document.getElementById('meshThreatNoticeText');
    if (!box || !text) return;

    text.textContent = message;
    box.classList.remove('hidden', 'is-settled');
    if (variant === 'settled') box.classList.add('is-settled');
}

function hideMeshNotice() {
    const box = document.getElementById('meshThreatNotice');
    if (box) box.classList.add('hidden');
}

// ==========================================================================
// Online / Offline Mode Toggle
// ==========================================================================

function applyConnectivityModeUI() {
    const toggleBtn = document.getElementById('connectivityModeToggle');
    const titleEl = document.getElementById('connectivityModeTitle');
    const subEl = document.getElementById('connectivityModeSub');
    const mobileBtn = document.getElementById('mobileModeToggle');

    const vaultCard = document.querySelector('.kp-vault-card');
    const reserveBadge = document.getElementById('reserveStatusBadge');
    const payCardTitle = document.getElementById('payCardTitle');
    const payModeBadge = document.getElementById('payModeBadge');
    const payModeText = document.getElementById('payModeText');
    const payBtn = document.getElementById('payButton');
    const payBtnLabel = document.getElementById('payButtonLabel');

    if (toggleBtn) {
        toggleBtn.classList.toggle('is-online', isOnlineMode);
        toggleBtn.setAttribute('aria-checked', String(isOnlineMode));
    }
    if (titleEl) titleEl.textContent = isOnlineMode ? 'Online 4G Mode' : 'Offline BLE Mode';
    if (subEl) subEl.textContent = isOnlineMode ? 'Direct Bank Uplink' : 'Local Mesh Active';
    if (mobileBtn) {
        mobileBtn.textContent = isOnlineMode ? '4G' : 'BLE';
        mobileBtn.classList.toggle('is-online', isOnlineMode);
    }
    if (vaultCard) vaultCard.classList.toggle('is-online', isOnlineMode);
    if (reserveBadge) {
        reserveBadge.textContent = isOnlineMode ? 'Online Uplink Active' : 'Offline Reserve Active';
        reserveBadge.classList.toggle('is-online', isOnlineMode);
    }
    if (payCardTitle) payCardTitle.textContent = isOnlineMode ? 'Send Online Payment' : 'Send Offline Payment';
    if (payModeBadge) payModeBadge.classList.toggle('is-online', isOnlineMode);
    if (payModeText) payModeText.textContent = isOnlineMode ? 'Direct 4G Uplink' : 'Direct Mesh';
    if (payBtn) payBtn.classList.toggle('is-online', isOnlineMode);
    if (payBtnLabel) payBtnLabel.textContent = isOnlineMode ? 'Pay Securely (Online)' : 'Pay Securely (Offline)';
}

function toggleConnectivityMode() {
    isOnlineMode = !isOnlineMode;
    applyConnectivityModeUI();
    renderMeshGraph(latestDeviceState);

    if (isOnlineMode) {
        showToast('Online 4G Mode active — payments settle directly via Bank Backend', 'info');
        appendTerminalLog('Connectivity switched to Online 4G Mode (Direct Bridge Uplink)', 'muted');
    } else {
        showToast('Offline BLE Mode active — payments propagate via local mesh', 'success');
        appendTerminalLog('Connectivity switched to Offline BLE Mode (Local Epidemic Gossip)', 'muted');
    }
}

// ==========================================================================
// Defense Gate Toggle (Real Redis SETNX Armed vs Unprotected Demo)
// ==========================================================================

function toggleDefenseGate() {
    isDefenseArmed = !isDefenseArmed;
    const btn = document.getElementById('defenseGateToggle');
    const lbl = document.getElementById('defenseGateLabel');
    const idempLbl = document.getElementById('idempotencyCheckLabel');
    const stateLabel = document.getElementById('adversaryStateLabel');

    if (btn) btn.classList.toggle('is-vulnerable', !isDefenseArmed);
    if (lbl) lbl.textContent = isDefenseArmed ? 'Redis SETNX: ARMED' : 'Vulnerable Demo: OFF';
    if (idempLbl) {
        idempLbl.textContent = isDefenseArmed
            ? 'Redis SETNX Idempotency Active'
            : 'WARNING: Replay Gate Bypassed (Simulation)';
    }
    if (stateLabel) {
        stateLabel.textContent = isDefenseArmed ? 'Safe State Preserved' : 'Vulnerable Mode Active';
        stateLabel.classList.toggle('is-alert', !isDefenseArmed);
    }

    if (isDefenseArmed) {
        showToast('Zero-Trust Defense ARMED (Redis SETNX + ECDSA active)', 'success');
        appendTerminalLog('Defense Gate ARMED: Redis SETNX + ECDSA secp256r1 enforced', 'emerald');
    } else {
        showToast('Vulnerable Demo Mode ON — replay attacks will simulate unblocked exploit', 'warning');
        appendTerminalLog('WARNING: Vulnerable Baseline Demo active — Redis SETNX gate bypassed for comparison', 'amber');
    }
    updateSidebarBadges();
}

// ==========================================================================
// Animated Balance & Offline Quota Bar
// ==========================================================================

function animateBalance(targetValue) {
    const el = document.getElementById('heroBalanceDisplay');
    if (!el) return;

    const target = Math.max(0, Number(targetValue) || 0);
    const startVal = lastRenderedBalance !== null ? lastRenderedBalance : target;
    lastRenderedBalance = target;

    if (Math.abs(startVal - target) < 0.005) {
        el.textContent = formatINR(target);
        return;
    }

    if (balanceAnimFrame) cancelAnimationFrame(balanceAnimFrame);

    const duration = 360;
    const startTime = performance.now();

    function step(now) {
        const progress = Math.min((now - startTime) / duration, 1);
        const ease = 1 - Math.pow(1 - progress, 3);
        const current = startVal + (target - startVal) * ease;
        el.textContent = formatINR(current);
        if (progress < 1) {
            balanceAnimFrame = requestAnimationFrame(step);
        } else {
            el.textContent = formatINR(target);
            balanceAnimFrame = null;
        }
    }
    balanceAnimFrame = requestAnimationFrame(step);
}

function updateVaultAndQuotaUI() {
    const senderVpa = document.getElementById('senderVpa')?.value || 'alice@demo';
    const senderAccount = latestAccounts.find(a => a.vpa === senderVpa);
    const dbBalance = senderAccount ? parseFloat(senderAccount.balance) : 0;

    const pendingOutgoing = pendingPackets
        .filter(p => p.senderVpa === senderVpa && p.status === 'GOSSIPING' && !p.isThreat)
        .reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);

    const settledOutgoing = latestTransactions
        .filter(t => t.senderVpa === senderVpa && t.status === 'SETTLED')
        .reduce((sum, t) => sum + (parseFloat(t.amount) || 0), 0);

    const availableBalance = Math.max(0, dbBalance - pendingOutgoing);
    animateBalance(availableBalance);

    const quotaCap = Math.max(dbBalance + settledOutgoing, 500);
    const totalSpent = settledOutgoing + pendingOutgoing;
    const pct = Math.min(100, Math.round((totalSpent / quotaCap) * 100));

    const spentEl = document.getElementById('quotaSpentLabel');
    const capEl = document.getElementById('quotaCapLabel');
    const fillEl = document.getElementById('quotaProgressFill');
    const trackEl = document.getElementById('quotaProgressTrack');

    if (spentEl) spentEl.textContent = `₹${formatINR(totalSpent)} spent`;
    if (capEl) capEl.textContent = `₹${formatINR(quotaCap)} quota (${pct}%)`;
    if (fillEl) {
        fillEl.style.width = `${pct}%`;
        fillEl.classList.toggle('is-high', pct >= 80);
    }
    if (trackEl) trackEl.setAttribute('aria-valuenow', String(pct));

    const keyPreviewEl = document.getElementById('activeKeyPreview');
    if (keyPreviewEl) {
        keyPreviewEl.textContent = senderAccount?.publicKey
            ? `${senderAccount.publicKey.substring(0, 14)}...`
            : 'Keystore...';
    }
}

// ==========================================================================
// Payment Form Controls: Recipient Grid, Quick Chips, 4-Digit PIN Boxes
// ==========================================================================

function renderRecipientChoices() {
    const senderVpa = document.getElementById('senderVpa')?.value || 'alice@demo';
    const receiverSel = document.getElementById('receiverVpa');
    const grid = document.getElementById('recipientGrid');
    if (!grid || !receiverSel) return;

    const candidates = ['alice@demo', 'bob@demo', 'carol@demo', 'dave@demo']
        .filter(vpa => vpa !== senderVpa)
        .slice(0, 3);

    if (!candidates.includes(receiverSel.value)) {
        receiverSel.value = candidates[0];
    }

    const activeVpa = receiverSel.value;
    grid.innerHTML = candidates.map((vpa, idx) => {
        const meta = ACCOUNT_LABELS[vpa] || { name: vpa, hop: `${idx + 1} Hop`, avatarClass: 'kp-avatar-emerald', initial: vpa[0].toUpperCase() };
        const hopLabel = idx === 0 ? 'Nearby' : idx === 1 ? '1 Hop' : '2 Hops';
        const isActive = vpa === activeVpa;
        return `
            <button class="kp-recipient-btn ${isActive ? 'active' : ''}" data-vpa="${vpa}" onclick="selectReceiver('${vpa}', this)" type="button">
                <span class="kp-avatar ${meta.avatarClass}">${meta.initial}</span>
                <span class="kp-recipient-meta">
                    <span class="kp-recipient-name">${escapeHtml(meta.name)}</span>
                    <span class="kp-recipient-hop">${hopLabel}</span>
                </span>
            </button>
        `;
    }).join('');
}

function selectReceiver(vpa, element) {
    const sel = document.getElementById('receiverVpa');
    if (sel) sel.value = vpa;

    document.querySelectorAll('.kp-recipient-btn').forEach(btn => btn.classList.remove('active'));
    if (element) {
        element.classList.add('active');
    } else {
        const match = document.querySelector(`.kp-recipient-btn[data-vpa="${vpa}"]`);
        if (match) match.classList.add('active');
    }
}

function addQuickAmount(delta) {
    const input = document.getElementById('amount');
    if (!input) return;
    const current = parseInt(input.value || '0', 10);
    input.value = String((Number.isNaN(current) ? 0 : current) + delta);
}

function setQuickAmount(amt) {
    addQuickAmount(amt);
}

function syncHiddenPin() {
    const boxes = [1, 2, 3, 4].map(i => document.getElementById(`pinDigit${i}`));
    const hidden = document.getElementById('pin');
    const combined = boxes.map(b => (b ? b.value : '')).join('');
    if (hidden) hidden.value = combined;
    return combined;
}

function clearPinError() {
    const pinSection = document.getElementById('pinSection');
    const pinErrorMsg = document.getElementById('pinErrorMsg');
    if (pinSection) pinSection.classList.remove('pin-error');
    if (pinErrorMsg) {
        pinErrorMsg.textContent = '';
        pinErrorMsg.classList.remove('visible');
    }
}

function showPinError(msg) {
    const pinSection = document.getElementById('pinSection');
    const pinErrorMsg = document.getElementById('pinErrorMsg');
    if (pinSection) {
        pinSection.classList.remove('pin-error');
        void pinSection.offsetWidth;
        pinSection.classList.add('pin-error');
    }
    if (pinErrorMsg) {
        pinErrorMsg.textContent = msg;
        pinErrorMsg.classList.add('visible');
    }
}

function setupPinBoxes() {
    const boxes = [1, 2, 3, 4].map(i => document.getElementById(`pinDigit${i}`)).filter(Boolean);
    if (boxes.length !== 4) return;

    boxes.forEach((box, idx) => {
        box.addEventListener('input', () => {
            const digits = box.value.replace(/\D/g, '');
            if (digits.length > 1) {
                digits.slice(0, 4).split('').forEach((d, offset) => {
                    if (boxes[offset]) boxes[offset].value = d;
                });
                const nextFocus = boxes[Math.min(digits.length, 3)];
                if (nextFocus) nextFocus.focus();
            } else {
                box.value = digits;
                if (digits && idx < 3) boxes[idx + 1].focus();
            }
            const combined = syncHiddenPin();
            if (combined.length > 0) clearPinError();
        });

        box.addEventListener('keydown', (e) => {
            if (e.key === 'Backspace' && !box.value && idx > 0) {
                boxes[idx - 1].value = '';
                boxes[idx - 1].focus();
                syncHiddenPin();
                e.preventDefault();
            } else if (e.key === 'ArrowLeft' && idx > 0) {
                boxes[idx - 1].focus();
            } else if (e.key === 'ArrowRight' && idx < 3) {
                boxes[idx + 1].focus();
            } else if (e.key === 'Enter') {
                sendPacket();
            }
        });

        box.addEventListener('paste', (e) => {
            const pasted = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 4);
            if (!pasted) return;
            e.preventDefault();
            pasted.split('').forEach((ch, pos) => {
                if (boxes[pos]) boxes[pos].value = ch;
            });
            syncHiddenPin();
            clearPinError();
            boxes[Math.min(pasted.length - 1, 3)].focus();
        });
    });
}

// ==========================================================================
// SVG BLE Mesh Topology Renderer & Dual-Tone (Emerald / Threat) Animations
// ==========================================================================

const MESH_NODE_COORDS = {
    'phone-alice':     { x: 96,  y: 115, title: 'Sender Phone',  sub: 'You (Origin)',      r: 30, kind: 'sender' },
    'phone-stranger1': { x: 280, y: 62,  title: 'Relay Node-1',  sub: 'stranger-1',        r: 22, kind: 'relay' },
    'phone-stranger2': { x: 280, y: 168, title: 'Relay Node-2',  sub: 'stranger-2',        r: 22, kind: 'relay' },
    'phone-stranger3': { x: 455, y: 115, title: 'Relay Node-3',  sub: 'stranger-3',        r: 22, kind: 'relay' },
    'phone-bridge':    { x: 630, y: 115, title: 'Online Bridge', sub: 'phone-bridge · 4G', r: 26, kind: 'bridge' },
    'backend':         { x: 800, y: 115, title: 'Bank Backend',  sub: 'Ledger API',        r: 28, kind: 'backend' }
};

const MESH_LINKS = [
    ['phone-alice', 'phone-stranger1'],
    ['phone-alice', 'phone-stranger2'],
    ['phone-stranger1', 'phone-stranger3'],
    ['phone-stranger2', 'phone-stranger3'],
    ['phone-stranger3', 'phone-bridge'],
    ['phone-bridge', 'backend']
];

function ensureSvgLayers(svg) {
    if (!svg.querySelector('#linksLayer')) {
        svg.innerHTML = `
            <defs>
                <filter id="kpGlowEmerald" x="-60%" y="-60%" width="220%" height="220%">
                    <feGaussianBlur stdDeviation="4" result="blur"/>
                    <feMerge>
                        <feMergeNode in="blur"/>
                        <feMergeNode in="SourceGraphic"/>
                    </feMerge>
                </filter>
                <filter id="kpGlowCyan" x="-60%" y="-60%" width="220%" height="220%">
                    <feGaussianBlur stdDeviation="4.5" result="blur"/>
                    <feMerge>
                        <feMergeNode in="blur"/>
                        <feMergeNode in="SourceGraphic"/>
                    </feMerge>
                </filter>
                <filter id="kpGlowRed" x="-60%" y="-60%" width="220%" height="220%">
                    <feGaussianBlur stdDeviation="4.5" result="blur"/>
                    <feMerge>
                        <feMergeNode in="blur"/>
                        <feMergeNode in="SourceGraphic"/>
                    </feMerge>
                </filter>
            </defs>
            <g id="linksLayer"></g>
            <g id="nodesLayer"></g>
            <g id="particlesLayer"></g>
        `;
    }
}

function renderMeshGraph(devices) {
    const svg = document.getElementById('meshSvg');
    if (!svg) return;

    ensureSvgLayers(svg);
    latestDeviceState = Array.isArray(devices) ? devices : [];

    const devMap = {};
    latestDeviceState.forEach(d => { devMap[d.deviceId] = d; });

    const linksLayer = svg.querySelector('#linksLayer');
    const nodesLayer = svg.querySelector('#nodesLayer');

    let linksHtml = '';
    MESH_LINKS.forEach(([src, dst], idx) => {
        const p1 = MESH_NODE_COORDS[src];
        const p2 = MESH_NODE_COORDS[dst];
        if (!p1 || !p2) return;

        const is4G = src === 'phone-bridge' && dst === 'backend';
        const srcHasPkt = (devMap[src]?.packetCount || 0) > 0;
        const dstHasPkt = (devMap[dst]?.packetCount || 0) > 0;
        const cls = is4G
            ? 'kp-svg-link-4g'
            : (srcHasPkt || dstHasPkt) ? 'kp-svg-link is-active'
            : (idx === 1 || idx === 3) ? 'kp-svg-link-dashed'
            : 'kp-svg-link';

        linksHtml += `<line id="meshLink-${idx}" class="${cls}" x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}"/>`;
    });

    if (isOnlineMode) {
        const pSender = MESH_NODE_COORDS['phone-alice'];
        const pBackend = MESH_NODE_COORDS['backend'];
        linksHtml += `<path d="M ${pSender.x} ${pSender.y - 30} Q 448 8 ${pBackend.x} ${pBackend.y - 28}" stroke="#38BDF8" stroke-opacity="0.45" stroke-width="1.5" stroke-dasharray="4 4" fill="none"/>`;
    }

    let nodesHtml = '';
    Object.entries(MESH_NODE_COORDS).forEach(([nodeId, coord]) => {
        const dev = devMap[nodeId] || {};
        const count = dev.packetCount || 0;
        const pktIds = dev.packetIds || [];
        const hasThreat = pktIds.some(id => threatPacketMeta.has(id));
        const displayId = pktIds.find(id => threatPacketMeta.has(id)) || pktIds[0];

        const isBackend = coord.kind === 'backend';
        const isBridge = coord.kind === 'bridge';
        const isSender = coord.kind === 'sender';

        let strokeColor = '#4B5563';
        let coreColor = '#6B7280';
        let strokeWidth = 1.6;
        let filterAttr = '';

        if (hasThreat && !isBackend) {
            strokeColor = '#EF4444';
            coreColor = '#EF4444';
            strokeWidth = 2.4;
            filterAttr = 'filter="url(#kpGlowRed)"';
        } else if (isBackend) {
            strokeColor = '#38BDF8';
            coreColor = '#38BDF8';
            strokeWidth = 2;
        } else if (isBridge) {
            strokeColor = count > 0 || isOnlineMode ? '#38BDF8' : '#10B981';
            coreColor = '#38BDF8';
            strokeWidth = 2;
        } else if (isSender || count > 0) {
            strokeColor = '#10B981';
            coreColor = '#10B981';
            strokeWidth = isSender ? 2.4 : 2;
            filterAttr = 'filter="url(#kpGlowEmerald)"';
        }

        const labelYTop = coord.y < 85;
        const titleY = labelYTop ? coord.y - coord.r - 20 : coord.y + coord.r + 18;
        const subY = labelYTop ? coord.y - coord.r - 8 : coord.y + coord.r + 32;
        const pillY = labelYTop ? coord.y + coord.r + 8 : coord.y - coord.r - 24;

        const pillTag = count > 0 && displayId ? `
            <g transform="translate(${coord.x - 36}, ${pillY})">
                <rect class="kp-svg-pkt-pill ${hasThreat ? 'is-threat' : ''}" width="72" height="17" rx="8.5"/>
                <text class="kp-svg-pkt-text ${hasThreat ? 'is-threat' : ''}" x="36" y="11.5">${hasThreat ? '⚠ ' : `${count}× `}${escapeHtml(displayId)}</text>
            </g>
        ` : '';

        const subText = isSender
            ? `${document.getElementById('senderVpa')?.value || 'alice@demo'}`
            : coord.sub;

        const subColor = hasThreat && !isBackend ? '#FCA5A5'
            : isSender ? '#10B981'
            : isBridge ? '#38BDF8'
            : isBackend ? '#10B981'
            : '#9CA3AF';

        nodesHtml += `
            <g id="node-${nodeId}">
                <circle class="kp-svg-node-ring" cx="${coord.x}" cy="${coord.y}" r="${coord.r}"
                        fill="#141519" stroke="${strokeColor}" stroke-width="${strokeWidth}" ${filterAttr}/>
                <circle cx="${coord.x}" cy="${coord.y}" r="${Math.max(4, Math.round(coord.r * 0.25))}" fill="${coreColor}"/>
                ${pillTag}
                <text x="${coord.x}" y="${titleY}" fill="#FFFFFF" font-family="'Plus Jakarta Sans', sans-serif" font-size="11.5" font-weight="700" text-anchor="middle">${escapeHtml(coord.title)}</text>
                <text x="${coord.x}" y="${subY}" fill="${subColor}" font-family="'JetBrains Mono', monospace" font-size="9.5" text-anchor="middle">${escapeHtml(subText)}</text>
            </g>
        `;
    });

    linksLayer.innerHTML = linksHtml;
    nodesLayer.innerHTML = nodesHtml;
}

function animateSvgOrb(p1, p2, { color = '#10B981', duration = 340, delay = 0, radius = 4.5, glow = 'url(#kpGlowEmerald)', onArrive } = {}) {
    const svg = document.getElementById('meshSvg');
    if (!svg) return;
    ensureSvgLayers(svg);
    const layer = svg.querySelector('#particlesLayer');
    if (!layer) return;

    return setTimeout(() => {
        const orb = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        orb.setAttribute('r', String(radius));
        orb.setAttribute('fill', color);
        orb.setAttribute('filter', glow);
        orb.setAttribute('cx', String(p1.x));
        orb.setAttribute('cy', String(p1.y));
        layer.appendChild(orb);

        const start = performance.now();
        function frame(now) {
            const t = Math.min((now - start) / duration, 1);
            const ease = 1 - Math.pow(1 - t, 2.5);
            orb.setAttribute('cx', (p1.x + (p2.x - p1.x) * ease).toFixed(2));
            orb.setAttribute('cy', (p1.y + (p2.y - p1.y) * ease).toFixed(2));
            if (t < 1) {
                requestAnimationFrame(frame);
            } else {
                orb.remove();
                if (typeof onArrive === 'function') onArrive();
            }
        }
        requestAnimationFrame(frame);
    }, delay);
}

function animateGossipParticles() {
    const hasThreat = threatPacketMeta.size > 0;
    const hasLegit = pendingPackets.some(p => p.status === 'GOSSIPING' && !p.isThreat);

    if (hasLegit || !hasThreat) {
        animateSvgOrb(MESH_NODE_COORDS['phone-alice'], MESH_NODE_COORDS['phone-stranger1'], { duration: 320, delay: 0 });
        animateSvgOrb(MESH_NODE_COORDS['phone-alice'], MESH_NODE_COORDS['phone-stranger2'], { duration: 320, delay: 40 });
        animateSvgOrb(MESH_NODE_COORDS['phone-stranger1'], MESH_NODE_COORDS['phone-stranger3'], { duration: 320, delay: 200 });
        animateSvgOrb(MESH_NODE_COORDS['phone-stranger2'], MESH_NODE_COORDS['phone-stranger3'], { duration: 320, delay: 240 });
        animateSvgOrb(MESH_NODE_COORDS['phone-stranger3'], MESH_NODE_COORDS['phone-bridge'], { duration: 340, delay: 380 });
    }

    if (hasThreat) {
        animateSvgOrb(MESH_NODE_COORDS['phone-stranger1'], MESH_NODE_COORDS['phone-stranger3'], {
            color: '#EF4444', glow: 'url(#kpGlowRed)', radius: 5, duration: 340, delay: 40
        });
        animateSvgOrb(MESH_NODE_COORDS['phone-stranger3'], MESH_NODE_COORDS['phone-bridge'], {
            color: '#EF4444', glow: 'url(#kpGlowRed)', radius: 5, duration: 340, delay: 260
        });
    }
}

function animateBridgeUpload(outcome, txId, customLabel = null) {
    const pBridge = MESH_NODE_COORDS['phone-bridge'];
    const pBackend = MESH_NODE_COORDS['backend'];
    const color = outcome === 'SETTLED' ? '#10B981'
        : outcome === 'EXPLOITED' ? '#F59E0B'
        : outcome === 'DUPLICATE_DROPPED' ? '#EF4444'
        : '#EF4444';
    const glow = outcome === 'SETTLED' ? 'url(#kpGlowEmerald)'
        : outcome === 'EXPLOITED' ? 'url(#kpGlowRed)'
        : 'url(#kpGlowRed)';

    animateSvgOrb(pBridge, pBackend, {
        color,
        duration: 360,
        radius: 5.5,
        glow,
        onArrive: () => {
            const svg = document.getElementById('meshSvg');
            const layer = svg?.querySelector('#particlesLayer');
            if (!layer) return;

            const badge = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            badge.setAttribute('x', String(pBackend.x));
            badge.setAttribute('y', String(pBackend.y - 38));
            badge.setAttribute('text-anchor', 'middle');
            badge.setAttribute('font-family', "'JetBrains Mono', monospace");
            badge.setAttribute('font-size', '10.5');
            badge.setAttribute('font-weight', '700');
            badge.setAttribute('fill', color);
            badge.textContent = customLabel || (
                outcome === 'SETTLED' ? `SETTLED #${txId}`
                : outcome === 'EXPLOITED' ? 'DOUBLE-SPEND!'
                : outcome === 'DUPLICATE_DROPPED' ? 'SETNX BLOCKED'
                : 'ECDSA BLOCKED'
            );
            layer.appendChild(badge);
            setTimeout(() => badge.remove(), 1600);
        }
    });
}

// ==========================================================================
// Offline Ledger Renderer
// ==========================================================================

function renderLedgerIcon(kind) {
    if (kind === 'blocked' || kind === 'exploited') {
        return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>`;
    }
    if (kind === 'gossip') {
        return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12a10 10 0 0 1 18-6"/><path d="M5 12a7 7 0 0 1 12-4"/><circle cx="12" cy="12" r="2"/></svg>`;
    }
    return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`;
}

function formatRouteHops(row) {
    if (row.status === 'BLOCKED' || row.status === 'EXPLOITED') {
        return row.hopsLabel || '0-Hop · Replay';
    }
    if (row.status === 'GOSSIPING') {
        if (!row.hops || row.hops <= 0) return 'Direct BLE';
        if (row.hops === 1) return '1 Hop via Peer';
        return `${row.hops} Hops via Bridge`;
    }
    if (row.hops === 0) return 'Direct 4G (0 Hops)';
    if (row.hops === 1) return '1 Hop via Bridge';
    return `${row.hops} Hops via Bridge`;
}

function renderOfflineLedger() {
    const tbody = document.getElementById('ledgerBody');
    if (!tbody) return;

    const settledTxIds = new Set(latestTransactions.map(t => t.id));
    pendingPackets = pendingPackets.filter(p => !(p.status === 'SETTLED' && p.txId && settledTxIds.has(p.txId)));

    const rows = [];

    pendingPackets.forEach(p => {
        const recMeta = ACCOUNT_LABELS[p.receiverVpa];
        const title = p.isThreat
            ? (p.threatKind === 'replay' ? 'Live Replay Clone (In Mesh)' : 'Forged Packet (Eve · In Mesh)')
            : (recMeta ? `${recMeta.name} (${p.receiverVpa})` : p.receiverVpa);
        rows.push({
            key: `pkt-${p.shortId}`,
            title,
            sub: `${p.isThreat ? 'Threat ' : ''}Packet #${p.shortId}`,
            time: formatLedgerDate(p.createdAt),
            sortTs: p.createdAt || Date.now(),
            hops: p.hops || 0,
            amount: p.amount,
            status: p.status,
            isNew: Boolean(p.isNew),
            justSettled: Boolean(p.justSettled)
        });
        p.isNew = false;
        p.justSettled = false;
    });

    blockedEvents.forEach(b => {
        rows.push({
            key: `blk-${b.id}`,
            title: b.title || 'Unknown Device Replay Attempt',
            sub: b.sub || 'Redis SETNX Blocked',
            time: formatLedgerDate(b.createdAt),
            sortTs: b.createdAt || Date.now(),
            hopsLabel: b.hopsLabel || '0-Hop · Replay',
            amount: b.amount,
            status: b.status || 'BLOCKED',
            isNew: Boolean(b.isNew)
        });
        b.isNew = false;
    });

    latestTransactions.forEach(tx => {
        const recMeta = ACCOUNT_LABELS[tx.receiverVpa];
        const title = recMeta ? `${recMeta.name} (${tx.receiverVpa})` : tx.receiverVpa;
        const isRejected = tx.status === 'REJECTED';
        const ts = tx.settledAt ? new Date(tx.settledAt).getTime() : Date.now();
        rows.push({
            key: `tx-${tx.id}`,
            title,
            sub: `Tx #${tx.id} · ${tx.bridgeNodeId || 'phone-bridge'}`,
            time: formatLedgerDate(tx.settledAt),
            sortTs: ts,
            hops: tx.hopCount ?? 0,
            amount: tx.amount,
            status: isRejected ? 'BLOCKED' : 'SETTLED',
            justSettled: recentlySettledTxIds.has(tx.id)
        });
    });

    rows.sort((a, b) => b.sortTs - a.sortTs);
    updateSidebarBadges();

    if (rows.length === 0) {
        tbody.innerHTML = `
            <tr class="kp-ledger-empty">
                <td colspan="5">No offline mesh transactions yet — submit a payment or simulate an attack.</td>
            </tr>
        `;
        return;
    }

    tbody.innerHTML = rows.map(row => {
        const isBlocked = row.status === 'BLOCKED';
        const isExploited = row.status === 'EXPLOITED';
        const isGossip = row.status === 'GOSSIPING';

        const pillClass = isExploited ? 'kp-status-exploited'
            : isBlocked ? 'kp-status-blocked'
            : isGossip ? 'kp-status-gossiping'
            : 'kp-status-settled';

        const pillText = isExploited ? 'Exploited (Demo)'
            : isBlocked ? 'Blocked'
            : isGossip ? 'Gossiping'
            : 'Settled';

        const rowAnim = row.isNew ? 'kp-row-enter' : row.justSettled ? 'kp-row-settled-flash' : '';
        const rowClass = `${isBlocked ? 'kp-ledger-row-blocked' : ''} ${rowAnim}`.trim();

        return `
            <tr class="${rowClass}" data-row-key="${escapeHtml(row.key)}">
                <td>
                    <div class="kp-ledger-contact">
                        <div class="kp-ledger-icon-box ${isBlocked || isExploited ? 'is-blocked' : ''}">
                            ${renderLedgerIcon(isExploited ? 'exploited' : isBlocked ? 'blocked' : isGossip ? 'gossip' : 'contact')}
                        </div>
                        <div>
                            <span>${escapeHtml(row.title)}</span>
                            <span class="kp-ledger-sub">${escapeHtml(row.sub)}</span>
                        </div>
                    </div>
                </td>
                <td class="kp-ledger-time">${escapeHtml(row.time)}</td>
                <td class="kp-ledger-hops">${escapeHtml(formatRouteHops(row))}</td>
                <td class="kp-ledger-amount">₹${formatINR(row.amount)}</td>
                <td class="kp-text-right">
                    <span class="kp-status-pill ${pillClass}">${pillText}</span>
                </td>
            </tr>
        `;
    }).join('');
}

// ==========================================================================
// In-Browser Edge Simulation Engine (Vercel Static Fallback)
// ==========================================================================

const KahinSimEngine = {
    accounts: [
        { vpa: 'alice@demo', holderName: 'Alice', balance: 5000.00, publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7pL8R4Q3o6X8h7F7vY9l1bK4n8+e7cW5mR2s9qV1tX4xZ8mP0uL6k2e9wY1a' },
        { vpa: 'bob@demo', holderName: 'Bob', balance: 1000.00, publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2xN9vK3p8rX1l5q9wY4a8bK7e6mR1tS5vX9zP2oU7eY4xW8mP1uL6k3e0zV2' },
        { vpa: 'carol@demo', holderName: 'Carol', balance: 2500.00, publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE9wY4a8bK7e6mR1tS5vX9zP2oU7eY4xW8mP1uL6k3e0zV2xN9vK3p8rX1l5q9' },
        { vpa: 'dave@demo', holderName: 'Dave', balance: 500.00, publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE4mT7zQ2p9wL6vX3bN8cR1yK5hJ2sF4gD9aP6mV3xZ0uL8k1e7wY2qB' }
    ],
    devices: [
        { deviceId: 'phone-alice', hasInternet: false, packetIds: [] },
        { deviceId: 'phone-stranger1', hasInternet: false, packetIds: [] },
        { deviceId: 'phone-stranger2', hasInternet: false, packetIds: [] },
        { deviceId: 'phone-stranger3', hasInternet: false, packetIds: [] },
        { deviceId: 'phone-bridge', hasInternet: true, packetIds: [] }
    ],
    packetStore: new Map(),
    idempotencyStore: new Set(),
    transactions: [],
    lastSettledPacket: null,
    nextTxId: 101,

    getMeshState() {
        return {
            devices: this.devices.map(d => ({
                deviceId: d.deviceId,
                hasInternet: d.hasInternet,
                packetCount: d.packetIds.length,
                packetIds: [...d.packetIds]
            })),
            idempotencyMode: 'Edge Redis SETNX Sim (Atomic Set)',
            idempotencyCacheSize: this.idempotencyStore.size,
            signatureAlgorithm: 'ECDSA (NIST P-256 / SHA256withECDSA)'
        };
    },

    getAccounts() { return JSON.parse(JSON.stringify(this.accounts)); },
    getTransactions() { return JSON.parse(JSON.stringify(this.transactions)); },

    sendPacket({ senderVpa, receiverVpa, amount, pin, ttl, startDevice }) {
        const cleanPin = pin != null ? String(pin).trim() : '';
        if (!/^\d{4}$/.test(cleanPin)) {
            throw new Error('4-digit UPI PIN is mandatory to encrypt and sign payment.');
        }
        const parsedAmount = parseFloat(amount);
        if (Number.isNaN(parsedAmount) || parsedAmount <= 0) {
            throw new Error('Amount must be greater than zero.');
        }

        const packetId = (Math.random().toString(16).substring(2) + '00000000').substring(0, 8) + '-edge-mesh';
        const shortId = packetId.substring(0, 8);
        const packet = {
            packetId,
            shortId,
            packetHash: 'e9a4' + Math.random().toString(16).substring(2, 10) + shortId,
            senderVpa: senderVpa || 'alice@demo',
            receiverVpa: receiverVpa || 'bob@demo',
            amount: parsedAmount,
            pin: cleanPin,
            ttl: ttl || 5,
            isSpoofed: false,
            hops: 0
        };
        this.packetStore.set(shortId, packet);

        const dev = this.devices.find(d => d.deviceId === (startDevice || 'phone-alice'));
        if (dev && !dev.packetIds.includes(shortId)) dev.packetIds.push(shortId);

        return { packetId, injectedAt: startDevice || 'phone-alice', ttl: packet.ttl, status: 'INJECTED' };
    },

    sendSpoofedPacket({ senderVpa, receiverVpa, amount, ttl, startDevice }) {
        const packetId = 'eve' + Math.random().toString(16).substring(2, 7) + '-spoof';
        const shortId = packetId.substring(0, 8);
        const packet = {
            packetId,
            shortId,
            packetHash: 'bad0' + shortId,
            senderVpa: senderVpa || 'alice@demo',
            receiverVpa: receiverVpa || 'bob@demo',
            amount: parseFloat(amount) || 500.00,
            pin: '0000',
            ttl: ttl || 5,
            isSpoofed: true,
            hops: 0
        };
        this.packetStore.set(shortId, packet);

        const dev = this.devices.find(d => d.deviceId === (startDevice || 'phone-stranger1'));
        if (dev && !dev.packetIds.includes(shortId)) dev.packetIds.push(shortId);

        return { packetId, injectedAt: startDevice || 'phone-stranger1', ttl: packet.ttl, status: 'SPOOFED_PACKET_INJECTED' };
    },

    simulateReplayAttack(req = {}) {
        let base = this.lastSettledPacket;
        if (!base) {
            const sid = ('pkt' + Math.random().toString(16).substring(2, 7)).substring(0, 8);
            const sender = req.senderVpa || 'alice@demo';
            const receiver = req.receiverVpa && req.receiverVpa !== sender ? req.receiverVpa : 'bob@demo';
            const amt = parseFloat(req.amount) > 0 ? parseFloat(req.amount) : 380.00;
            base = {
                packetId: sid + '-capture',
                shortId: sid,
                packetHash: 'sha256-' + sid + '9840214',
                senderVpa: sender,
                receiverVpa: receiver,
                amount: amt,
                pin: '1234',
                ttl: 5,
                isSpoofed: false,
                hops: 0
            };
            this.idempotencyStore.add(base.packetHash);
        }

        if (req.injectToMesh) {
            const cloneShort = ('rpl' + Math.random().toString(16).substring(2, 7)).substring(0, 8);
            const clone = { ...base, packetId: cloneShort + '-replay', shortId: cloneShort, ttl: 5, hops: 0 };
            this.packetStore.set(cloneShort, clone);
            const targetDev = this.devices.find(d => d.deviceId === (req.startDevice || 'phone-stranger1'));
            if (targetDev && !targetDev.packetIds.includes(cloneShort)) targetDev.packetIds.push(cloneShort);

            return {
                packetId: clone.packetId,
                shortPacketId: cloneShort,
                packetHash: base.packetHash,
                shortHash: base.packetHash.substring(0, 8),
                injectedAt: req.startDevice || 'phone-stranger1',
                status: 'REPLAY_INJECTED_IN_MESH',
                idempotencyMode: 'Edge Redis SETNX Sim (Atomic Set)',
                cacheSize: this.idempotencyStore.size,
                senderVpa: base.senderVpa,
                receiverVpa: base.receiverVpa,
                amount: base.amount,
                checkedAt: new Date().toISOString()
            };
        }

        if (!this.idempotencyStore.has(base.packetHash)) {
            this.idempotencyStore.add(base.packetHash);
        }

        return {
            packetId: base.packetId,
            shortPacketId: base.shortId,
            packetHash: base.packetHash,
            shortHash: base.packetHash.substring(0, 8),
            outcome: 'DUPLICATE_DROPPED',
            reason: 'duplicate_idempotency_hit',
            idempotencyMode: 'Edge Redis SETNX Sim (Atomic Set)',
            cacheSize: this.idempotencyStore.size,
            hopCount: 0,
            senderVpa: base.senderVpa,
            receiverVpa: base.receiverVpa,
            amount: base.amount,
            checkedAt: new Date().toISOString()
        };
    },

    gossip() {
        let transfers = 0;
        const links = [
            ['phone-alice', 'phone-stranger1'],
            ['phone-alice', 'phone-stranger2'],
            ['phone-stranger1', 'phone-stranger3'],
            ['phone-stranger2', 'phone-stranger3'],
            ['phone-stranger3', 'phone-bridge']
        ];

        const snapshot = new Map(this.devices.map(d => [d.deviceId, [...d.packetIds]]));
        links.forEach(([srcId, dstId]) => {
            const dst = this.devices.find(d => d.deviceId === dstId);
            const srcIds = snapshot.get(srcId) || [];
            if (!dst) return;

            srcIds.forEach(sid => {
                const pkt = this.packetStore.get(sid);
                if (pkt && pkt.ttl > 0 && !dst.packetIds.includes(sid)) {
                    dst.packetIds.push(sid);
                    pkt.ttl = Math.max(0, pkt.ttl - 1);
                    pkt.hops += 1;
                    transfers += 1;
                }
            });
        });

        return { transfers };
    },

    flushBridges() {
        const bridge = this.devices.find(d => d.deviceId === 'phone-bridge');
        if (!bridge || bridge.packetIds.length === 0) return { uploadsAttempted: 0, results: [] };

        const results = [];
        const packetsToProcess = [...bridge.packetIds];

        packetsToProcess.forEach(sid => {
            const pkt = this.packetStore.get(sid);
            if (!pkt) return;

            if (pkt.isSpoofed) {
                results.push({ bridgeNode: 'phone-bridge', packetId: sid, outcome: 'INVALID', reason: 'invalid_sender_signature', transactionId: -1 });
            } else if (this.idempotencyStore.has(pkt.packetHash)) {
                results.push({ bridgeNode: 'phone-bridge', packetId: sid, outcome: 'DUPLICATE_DROPPED', reason: 'idempotency_cache_hit', transactionId: -1 });
            } else {
                this.idempotencyStore.add(pkt.packetHash);
                const sender = this.accounts.find(a => a.vpa === pkt.senderVpa);
                const receiver = this.accounts.find(a => a.vpa === pkt.receiverVpa);
                if (sender && sender.balance < pkt.amount) {
                    results.push({ bridgeNode: 'phone-bridge', packetId: sid, outcome: 'INVALID', reason: 'insufficient_balance', transactionId: -1 });
                    return;
                }
                if (sender) sender.balance -= pkt.amount;
                if (receiver) receiver.balance += pkt.amount;

                const txId = this.nextTxId++;
                this.lastSettledPacket = pkt;
                this.transactions.unshift({
                    id: txId,
                    senderVpa: pkt.senderVpa,
                    receiverVpa: pkt.receiverVpa,
                    amount: pkt.amount,
                    status: 'SETTLED',
                    bridgeNodeId: 'phone-bridge',
                    hopCount: pkt.hops || 0,
                    settledAt: new Date().toISOString()
                });
                results.push({ bridgeNode: 'phone-bridge', packetId: sid, outcome: 'SETTLED', transactionId: txId, reason: '' });
            }
        });

        return { uploadsAttempted: packetsToProcess.length, results };
    },

    reset() {
        this.accounts = [
            { vpa: 'alice@demo', holderName: 'Alice', balance: 5000.00, publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7pL8R4Q3o6X8h7F7vY9l1bK4n8+e7cW5mR2s9qV1tX4xZ8mP0uL6k2e9wY1a' },
            { vpa: 'bob@demo', holderName: 'Bob', balance: 1000.00, publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2xN9vK3p8rX1l5q9wY4a8bK7e6mR1tS5vX9zP2oU7eY4xW8mP1uL6k3e0zV2' },
            { vpa: 'carol@demo', holderName: 'Carol', balance: 2500.00, publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE9wY4a8bK7e6mR1tS5vX9zP2oU7eY4xW8mP1uL6k3e0zV2xN9vK3p8rX1l5q9' },
            { vpa: 'dave@demo', holderName: 'Dave', balance: 500.00, publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE4mT7zQ2p9wL6vX3bN8cR1yK5hJ2sF4gD9aP6mV3xZ0uL8k1e7wY2qB' }
        ];
        this.devices.forEach(d => { d.packetIds = []; });
        this.packetStore.clear();
        this.idempotencyStore.clear();
        this.transactions = [];
        this.lastSettledPacket = null;
        this.nextTxId = 101;
        return { status: 'mesh and idempotency cache cleared' };
    }
};

if (typeof window !== 'undefined') window.KahinSimEngine = KahinSimEngine;
if (typeof globalThis !== 'undefined') globalThis.KahinSimEngine = KahinSimEngine;

// ==========================================================================
// Unified API Gateway
// ==========================================================================

async function apiFetch(url, options = {}) {
    if (!isSimulationMode) {
        let res;
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 1600);
            res = await fetch(url, { ...options, signal: controller.signal });
            clearTimeout(timeoutId);
        } catch (err) {
            isSimulationMode = true;
            showToast('KahinPAY Edge Simulation Engine active', 'info');
            res = null;
        }

        if (res) {
            if (res.ok) return await res.json();
            if (res.status === 404) {
                isSimulationMode = true;
                showToast('KahinPAY Edge Simulation Engine active', 'info');
            } else {
                const errPayload = await res.json().catch(() => ({}));
                throw new Error(errPayload.message || errPayload.error || `Request failed (${res.status})`);
            }
        }
    }

    const pathname = url.split('?')[0];
    const body = options.body ? JSON.parse(options.body) : {};
    if (pathname === '/api/mesh/state') return KahinSimEngine.getMeshState();
    if (pathname === '/api/accounts') return KahinSimEngine.getAccounts();
    if (pathname === '/api/transactions') return KahinSimEngine.getTransactions();
    if (pathname === '/api/demo/send') return KahinSimEngine.sendPacket(body);
    if (pathname === '/api/demo/spoof') return KahinSimEngine.sendSpoofedPacket(body);
    if (pathname === '/api/demo/replay') return KahinSimEngine.simulateReplayAttack(body);
    if (pathname === '/api/mesh/gossip') return KahinSimEngine.gossip();
    if (pathname === '/api/mesh/flush') return KahinSimEngine.flushBridges();
    if (pathname === '/api/mesh/reset') return KahinSimEngine.reset();
    return {};
}

// ==========================================================================
// Master Data Hydration
// ==========================================================================

async function refresh() {
    try {
        const m = await apiFetch('/api/mesh/state');
        if (m && Array.isArray(m.devices)) {
            renderMeshGraph(m.devices);

            const totalMeshPkts = m.devices.reduce((acc, d) => acc + (d.packetCount || 0), 0);
            const bridgePkts = m.devices.find(d => d.hasInternet)?.packetCount || 0;
            const statusEl = document.getElementById('meshStatusText');
            if (statusEl) {
                if (threatPacketMeta.size > 0) {
                    statusEl.textContent = `Live Threat Active (${threatPacketMeta.size}) · Run Gossip & Bridge Upload`;
                } else if (bridgePkts > 0) {
                    statusEl.textContent = `Bridge Ready · ${bridgePkts} Packet(s) Queued for Upload`;
                } else if (totalMeshPkts > 0) {
                    statusEl.textContent = `Mesh Connected · ${totalMeshPkts} Packet Copy(s) Gossiping`;
                } else {
                    statusEl.textContent = isOnlineMode
                        ? 'Online 4G Uplink · Direct Bank Sync Ready'
                        : 'Mesh Connected · 3 Hops to Bridge';
                }
            }

            const cacheInfoEl = document.getElementById('cacheInfo');
            if (cacheInfoEl) {
                cacheInfoEl.textContent = `Idempotency Store: ${m.idempotencyMode || 'ConcurrentHashMap'} · Cached Hashes: ${m.idempotencyCacheSize ?? 0}`;
            }

            const enclaveEl = document.getElementById('cryptoEnclaveLabel');
            if (enclaveEl) {
                enclaveEl.textContent = isSimulationMode ? 'Edge Keystore Sim' : 'Spring Security Enclave';
            }

            const idempCheckEl = document.getElementById('idempotencyCheckLabel');
            if (idempCheckEl && isDefenseArmed) {
                const mode = String(m.idempotencyMode || '');
                idempCheckEl.textContent = mode.toLowerCase().includes('redis') && !mode.toLowerCase().includes('sim')
                    ? 'Redis SETNX Idempotency Active'
                    : 'Redis SETNX / Atomic Claim Gate Active';
            }
            updateSidebarBadges();
        }

        const accs = await apiFetch('/api/accounts');
        if (Array.isArray(accs)) {
            latestAccounts = accs;
            updateVaultAndQuotaUI();
        }

        const txs = await apiFetch('/api/transactions');
        if (Array.isArray(txs)) {
            latestTransactions = txs;
            updateVaultAndQuotaUI();
            renderOfflineLedger();
        }
    } catch (err) {
        console.error('Refresh error:', err);
    }
}

// ==========================================================================
// Step 1: Pay Securely (Offline / Online) -> Guided Advance to Step 2 / Step 3
// ==========================================================================

async function sendPacket() {
    const senderVpa = document.getElementById('senderVpa')?.value || 'alice@demo';
    const receiverVpa = document.getElementById('receiverVpa')?.value || 'bob@demo';
    const amountEl = document.getElementById('amount');
    const pinStr = syncHiddenPin().trim();
    const amount = parseFloat(amountEl?.value);
    const payBtn = document.getElementById('payButton');

    if (Number.isNaN(amount) || amount <= 0) {
        showToast('Please enter a valid payment amount greater than ₹0', 'error');
        if (amountEl) amountEl.focus();
        return;
    }

    if (senderVpa === receiverVpa) {
        showToast('Sender and receiver cannot be the same VPA', 'error');
        return;
    }

    if (!/^\d{4}$/.test(pinStr)) {
        showPinError('Please enter your 4-digit UPI PIN before paying.');
        appendTerminalLog('Blocked: 4-digit UPI PIN required to sign ECDSA secp256r1 payload', 'red');
        showToast('4-digit UPI PIN is mandatory to pay', 'error');
        document.getElementById('pinDigit1')?.focus();
        return;
    }

    clearPinError();
    if (payBtn) payBtn.disabled = true;

    try {
        const startDevice = isOnlineMode ? 'phone-bridge' : 'phone-alice';
        const r = await apiFetch('/api/demo/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                senderVpa,
                receiverVpa,
                amount,
                pin: pinStr,
                ttl: 5,
                startDevice
            })
        });

        const shortId = (r.packetId || '').substring(0, 8);
        pendingPackets.unshift({
            id: r.packetId,
            shortId,
            senderVpa,
            receiverVpa,
            amount,
            createdAt: Date.now(),
            hops: 0,
            status: 'GOSSIPING',
            isThreat: false,
            isNew: true
        });

        [1, 2, 3, 4].forEach(i => {
            const box = document.getElementById(`pinDigit${i}`);
            if (box) box.value = '';
        });
        syncHiddenPin();
        hideMeshNotice();

        completedSteps.add('pay-vault');
        updateVaultAndQuotaUI();
        renderOfflineLedger();

        appendTerminalLog(`Signed canonical payload (${senderVpa} → ${receiverVpa}, ₹${formatINR(amount)}) via ECDSA secp256r1`, 'emerald');
        appendTerminalLog(`Encrypted packet #${shortId} with RSA-2048 OAEP + AES-256-GCM`, 'muted');

        if (isOnlineMode) {
            showToast(`₹${formatINR(amount)} signed — settling directly via Online 4G Bridge`, 'success');
            await refresh();
            await flushBridges({ autoAdvanceTarget: 'offline-ledger' });
        } else {
            showToast(`₹${formatINR(amount)} signed — moving to BLE Mesh Topology`, 'success');
            await refresh();
            scheduleScreenAdvance('ble-mesh', 750);
        }
    } catch (e) {
        const msg = e?.message || 'Error creating signed payment packet';
        if (msg.toLowerCase().includes('pin')) {
            showPinError(msg);
            document.getElementById('pinDigit1')?.focus();
        }
        appendTerminalLog(`Blocked: ${msg}`, 'red');
        showToast(msg, 'error');
    } finally {
        if (payBtn) payBtn.disabled = false;
    }
}

// ==========================================================================
// Step 2: Live BLE Mesh Controls (Gossip Round, Bridge Upload, Reset)
// ==========================================================================

async function gossip() {
    try {
        const r = await apiFetch('/api/mesh/gossip', { method: 'POST' });

        animateGossipParticles();

        pendingPackets.forEach(p => {
            if (p.status === 'GOSSIPING') {
                p.hops = Math.min((p.hops || 0) + 1, 3);
            }
        });
        renderOfflineLedger();

        appendTerminalLog(`BLE Gossip Round: ${r.transfers ?? 0} peer transfer(s) across mesh relays`, 'amber');
        showToast(`Gossip round complete: ${r.transfers ?? 0} peer transfer(s)`, 'info');

        setTimeout(refresh, 380);
    } catch (e) {
        showToast('BLE gossip round failed', 'error');
        console.error(e);
    }
}

async function flushBridges({ autoAdvanceTarget = 'offline-ledger' } = {}) {
    try {
        const r = await apiFetch('/api/mesh/flush', { method: 'POST' });
        const results = Array.isArray(r.results) ? r.results : [];

        appendTerminalLog(`Bridge Upload: ${r.uploadsAttempted ?? 0} packet(s) submitted to /api/bridge/ingest`, 'muted');

        if (results.length === 0) {
            showToast('No packets on Online Bridge yet — click 1. Gossip Round first', 'warning');
            return;
        }

        let settledCount = 0;
        let blockedCount = 0;
        let exploitedCount = 0;

        results.forEach(res => {
            const threatInfo = threatPacketMeta.get(res.packetId);

            // Handle Vulnerable Demo Comparison when Defense Gate is OFF on a replay threat
            if (!isDefenseArmed && threatInfo?.kind === 'replay' && res.outcome === 'DUPLICATE_DROPPED') {
                exploitedCount++;
                animateBridgeUpload('EXPLOITED', -1, 'DOUBLE-SPEND!');
                threatPacketMeta.delete(res.packetId);

                const idx = pendingPackets.findIndex(p => p.shortId === res.packetId);
                if (idx >= 0) pendingPackets.splice(idx, 1);

                blockedEvents.unshift({
                    id: `${res.packetId}-${Date.now()}`,
                    title: 'Unprotected Server Replay (Demo)',
                    sub: 'SETNX Bypassed → Double-Spend Alert',
                    createdAt: Date.now(),
                    hopsLabel: 'Mesh Bridge · Unprotected',
                    amount: threatInfo.amount || 380,
                    status: 'EXPLOITED',
                    isNew: true
                });

                triggerAdversaryPulse(true);
                appendTerminalLog(`[EXPLOIT DEMO] Replay #${res.packetId} bypassed disabled SETNX gate → Double-spend simulated!`, 'red');
                showToast('Vulnerable Demo: Replay bypassed unprotected server!', 'error');
                return;
            }

            animateBridgeUpload(res.outcome, res.transactionId);

            if (res.outcome === 'SETTLED') {
                settledCount++;
                const pending = pendingPackets.find(p => p.shortId === res.packetId);
                if (pending) {
                    pending.status = 'SETTLED';
                    pending.txId = res.transactionId;
                    pending.justSettled = true;
                }
                if (res.transactionId && res.transactionId > 0) {
                    recentlySettledTxIds.add(res.transactionId);
                    setTimeout(() => recentlySettledTxIds.delete(res.transactionId), 1500);
                }

                appendTerminalLog(`[SETTLED] ${res.bridgeNode} packet #${res.packetId} → ECDSA & AES-GCM verified (Tx #${res.transactionId})`, 'emerald');
                showToast(`Settled Tx #${res.transactionId} via ${res.bridgeNode}`, 'success');
            } else if (res.outcome === 'DUPLICATE_DROPPED') {
                const isLiveReplay = Boolean(threatInfo);
                if (isLiveReplay) {
                    blockedCount++;
                    threatPacketMeta.delete(res.packetId);
                    const idx = pendingPackets.findIndex(p => p.shortId === res.packetId);
                    if (idx >= 0) pendingPackets.splice(idx, 1);

                    blockedEvents.unshift({
                        id: `${res.packetId}-${Date.now()}`,
                        title: 'Live Mesh Replay Blocked',
                        sub: `Redis SETNX Hash Hit (#${threatInfo.shortHash || res.packetId})`,
                        createdAt: Date.now(),
                        hopsLabel: 'Mesh Bridge',
                        amount: threatInfo.amount || 380,
                        status: 'BLOCKED',
                        isNew: true
                    });
                    triggerAdversaryPulse(true);
                    appendTerminalLog(`[SETNX BLOCKED] Replay #${res.packetId} caught at Bank Backend after mesh hop!`, 'red');
                    showToast(`Live replay #${res.packetId} blocked by Redis SETNX!`, 'error');
                } else {
                    appendTerminalLog(`[SETNX DROP] ${res.bridgeNode} packet #${res.packetId} → Duplicate ciphertext dropped`, 'amber');
                    showToast(`Duplicate packet #${res.packetId} dropped by idempotency gate`, 'warning');
                }
            } else {
                blockedCount++;
                threatPacketMeta.delete(res.packetId);
                const idx = pendingPackets.findIndex(p => p.shortId === res.packetId);
                const removed = idx >= 0 ? pendingPackets.splice(idx, 1)[0] : null;
                if (res.reason !== 'insufficient_balance') {
                    blockedEvents.unshift({
                        id: `${res.packetId}-${Date.now()}`,
                        title: res.reason === 'invalid_sender_signature'
                            ? 'Forged Signature Blocked (Eve)'
                            : 'Rejected Mesh Packet',
                        sub: `Reason: ${res.reason || 'verification_failed'}`,
                        createdAt: Date.now(),
                        hopsLabel: 'Mesh Bridge',
                        amount: removed ? removed.amount : (threatInfo?.amount || 500),
                        status: 'BLOCKED',
                        isNew: true
                    });
                }
                triggerAdversaryPulse(true);
                appendTerminalLog(`[REJECTED] ${res.bridgeNode} packet #${res.packetId} → ${res.reason}`, 'red');
                showToast(`Packet #${res.packetId} blocked: ${res.reason}`, 'error');
            }
        });

        completedSteps.add('ble-mesh');
        updateVaultAndQuotaUI();
        renderOfflineLedger();
        setTimeout(refresh, 220);

        if (exploitedCount > 0) {
            showMeshNotice('Unprotected Server Demo: Replayed packet bypassed Redis SETNX!', 'threat');
        } else if (blockedCount > 0) {
            showMeshNotice(`Security Gate blocked ${blockedCount} threat packet(s) at Bank Backend.`, 'threat');
            if (autoAdvanceTarget && settledCount === 0) {
                scheduleScreenAdvance('attack-lab', 1100);
            } else if (autoAdvanceTarget) {
                scheduleScreenAdvance(autoAdvanceTarget, 1100);
            }
        } else if (settledCount > 0) {
            showMeshNotice(`Settled ${settledCount} transaction(s) atomically at Bank Backend.`, 'settled');
            if (autoAdvanceTarget) {
                scheduleScreenAdvance(autoAdvanceTarget, 1050);
            }
        }
    } catch (e) {
        showToast('Bridge upload failed', 'error');
        console.error(e);
    }
}

async function resetMesh() {
    try {
        await apiFetch('/api/mesh/reset', { method: 'POST' });
        pendingPackets = [];
        blockedEvents = [];
        threatPacketMeta.clear();
        hideMeshNotice();

        const stateLabel = document.getElementById('adversaryStateLabel');
        if (stateLabel) {
            stateLabel.textContent = 'Safe State Preserved';
            stateLabel.classList.remove('is-alert');
        }

        appendTerminalLog('Mesh buffers & idempotency cache flushed via /api/mesh/reset', 'muted');
        showToast('Mesh buffers & idempotency cache cleared', 'info');
        await refresh();
    } catch (e) {
        showToast('Reset failed', 'error');
        console.error(e);
    }
}

// ==========================================================================
// Real-Time Attack Injection & Attack Lab Simulation
// ==========================================================================

function triggerAdversaryPulse(isAlert = true) {
    const card = document.getElementById('adversaryCard');
    const stateLabel = document.getElementById('adversaryStateLabel');
    if (card) {
        card.classList.remove('is-pulsing');
        void card.offsetWidth;
        card.classList.add('is-pulsing');
        setTimeout(() => card.classList.remove('is-pulsing'), 1400);
    }
    if (stateLabel && isAlert) {
        stateLabel.textContent = isDefenseArmed ? 'Replay Neutralized' : 'EXPLOIT ALERT (DEMO)';
        stateLabel.classList.add('is-alert');
        setTimeout(() => {
            stateLabel.textContent = isDefenseArmed ? 'Safe State Preserved' : 'Vulnerable Mode Active';
            if (isDefenseArmed) stateLabel.classList.remove('is-alert');
        }, 2600);
    }
}

/**
 * Injects a live threat packet (cloned Replay or forged ECDSA Spoof) directly into
 * Relay Node-1 (phone-stranger1) so the user can watch it travel across BLE Mesh
 * in real time on Gossip Round -> Bridge Upload.
 */
async function injectLiveThreat(kind = 'replay', { stayOnMesh = false } = {}) {
    const senderVpa = document.getElementById('senderVpa')?.value || 'alice@demo';
    const receiverVpa = document.getElementById('receiverVpa')?.value || 'bob@demo';
    const rawAmt = parseFloat(document.getElementById('amount')?.value || '380');
    const amount = !Number.isNaN(rawAmt) && rawAmt > 0 ? rawAmt : 380;

    try {
        if (kind === 'spoof') {
            const r = await apiFetch('/api/demo/spoof', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    senderVpa,
                    receiverVpa,
                    amount,
                    pin: '0000',
                    ttl: 5,
                    startDevice: 'phone-stranger1'
                })
            });
            const shortId = (r.packetId || '').substring(0, 8);
            threatPacketMeta.set(shortId, { kind: 'spoof', amount, senderVpa, receiverVpa });
            pendingPackets.unshift({
                id: r.packetId,
                shortId,
                senderVpa,
                receiverVpa,
                amount,
                createdAt: Date.now(),
                hops: 0,
                status: 'GOSSIPING',
                isThreat: true,
                threatKind: 'spoof',
                isNew: true
            });
            appendTerminalLog(`Live Spoof #${shortId} injected at stranger-1 — run Gossip Round & Bridge Upload`, 'amber');
            showToast(`Forged packet #${shortId} active on Relay Node-1 — click Gossip Round!`, 'warning');
        } else {
            const r = await apiFetch('/api/demo/replay', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    senderVpa,
                    receiverVpa,
                    amount,
                    ttl: 5,
                    startDevice: 'phone-stranger1',
                    injectToMesh: true
                })
            });
            const shortId = r.shortPacketId || (r.packetId || '').substring(0, 8);
            threatPacketMeta.set(shortId, {
                kind: 'replay',
                amount: r.amount ?? amount,
                senderVpa: r.senderVpa || senderVpa,
                receiverVpa: r.receiverVpa || receiverVpa,
                shortHash: r.shortHash
            });
            pendingPackets.unshift({
                id: r.packetId,
                shortId,
                senderVpa: r.senderVpa || senderVpa,
                receiverVpa: r.receiverVpa || receiverVpa,
                amount: r.amount ?? amount,
                createdAt: Date.now(),
                hops: 0,
                status: 'GOSSIPING',
                isThreat: true,
                threatKind: 'replay',
                isNew: true
            });
            appendTerminalLog(`Live Replay Clone #${shortId} (new packetId, same ciphertext) injected at stranger-1`, 'amber');
            showToast(`Replay clone #${shortId} active on Relay Node-1 — run Gossip & Bridge Upload!`, 'warning');
        }

        hideMeshNotice();
        renderOfflineLedger();
        await refresh();

        if (!stayOnMesh && activeScreen !== 'ble-mesh') {
            switchScreen('ble-mesh');
        }
    } catch (e) {
        showToast(e?.message || 'Failed to inject live threat into mesh', 'error');
        console.error(e);
    }
}

async function runAttackSimulation() {
    const btn = document.getElementById('replayAttackBtn');
    const senderVpa = document.getElementById('senderVpa')?.value || 'alice@demo';
    const receiverVpa = document.getElementById('receiverVpa')?.value || 'bob@demo';
    const rawAmt = parseFloat(document.getElementById('amount')?.value || '380');
    const amount = !Number.isNaN(rawAmt) && rawAmt > 0 ? rawAmt : 380;

    if (btn) btn.disabled = true;

    try {
        const res = await apiFetch('/api/demo/replay', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ senderVpa, receiverVpa, amount, injectToMesh: false })
        });

        triggerAdversaryPulse(true);
        completedSteps.add('attack-lab');

        const shortHash = res.shortHash || (res.packetHash || '').substring(0, 8) || '9840214';
        const shortPkt = res.shortPacketId || (res.packetId || '').substring(0, 8) || 'PKT-9821';
        const storeLabel = res.idempotencyMode || 'Redis SETNX';

        if (!isDefenseArmed) {
            appendTerminalLog(`Replay attempt #${shortPkt} (hash ${shortHash}...) sent with Redis SETNX BYPASSED`, 'amber');
            appendTerminalLog(`[VULNERABLE DEMO] Unprotected server accepted duplicate packet → Double-spend ₹${formatINR(res.amount ?? amount)}!`, 'red');

            blockedEvents.unshift({
                id: `${shortHash}-${Date.now()}`,
                title: 'Unprotected Server Replay (Demo)',
                sub: `SETNX Bypassed (#${shortHash}) · Double-Spend Risk`,
                createdAt: Date.now(),
                hopsLabel: '0-Hop · Unprotected',
                amount: res.amount ?? amount,
                status: 'EXPLOITED',
                isNew: true
            });

            renderOfflineLedger();
            showToast('Vulnerable Demo: Replay succeeded without Redis SETNX!', 'error');
            return;
        }

        appendTerminalLog(`Nonce & ciphertext hash check initiated for packet #${shortPkt}`, 'muted');
        appendTerminalLog(`Duplicate hash ${shortHash}... detected in ${storeLabel} (SETNX)`, 'amber');
        appendTerminalLog(`Replay attack neutralized · Transaction blocked (${res.hopCount ?? 0}-Hop)`, 'red');

        blockedEvents.unshift({
            id: `${shortHash}-${Date.now()}`,
            title: 'Unknown Device Replay Attempt',
            sub: `Redis SETNX Hash Hit (#${shortHash})`,
            createdAt: Date.now(),
            hopsLabel: `${res.hopCount ?? 0}-Hop · Direct BLE`,
            amount: res.amount ?? amount,
            status: 'BLOCKED',
            isNew: true
        });

        renderOfflineLedger();
        showToast(`Replay attack blocked by ${storeLabel}`, 'error');
        await refresh();
    } catch (e) {
        showToast(e?.message || 'Replay simulation failed', 'error');
        console.error(e);
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function sendSpoofedPacket() {
    return injectLiveThreat('spoof', { stayOnMesh: activeScreen === 'ble-mesh' });
}

// ==========================================================================
// Bootstrap & Initialization
// ==========================================================================

document.addEventListener('DOMContentLoaded', () => {
    setupPinBoxes();
    applyConnectivityModeUI();
    renderRecipientChoices();
    switchScreen('pay-vault');

    const modeBtn = document.getElementById('connectivityModeToggle');
    if (modeBtn) {
        modeBtn.addEventListener('click', toggleConnectivityMode);
    }

    const senderSel = document.getElementById('senderVpa');
    if (senderSel) {
        senderSel.addEventListener('change', () => {
            lastRenderedBalance = null;
            renderRecipientChoices();
            updateVaultAndQuotaUI();
            renderMeshGraph(latestDeviceState);
        });
    }

    refresh();
    setInterval(refresh, 3000);
});
