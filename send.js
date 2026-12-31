require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

// ---- Config ----
const IMAGE_PATH = path.join(__dirname, process.env.IMAGE_FILE || 'happy-new-year.jpg');
const CAPTION_RAW = process.env.CAPTION || 'Happy New Year!';
const CAPTION = CAPTION_RAW.replace(/\\n/g, '\n');
const DRY_RUN = (process.env.DRY_RUN || 'true').toLowerCase() !== 'false';
const TEST_CONTACT_RAW = (process.env.TEST_CONTACT || '').replace(/\D/g, '');
const TEST_CONTACT_ID = TEST_CONTACT_RAW ? `${TEST_CONTACT_RAW}@c.us` : '';

const SESSION_DIR = path.join(__dirname, 'wwebjs_session');
const CLIENT_IDS = ['ny-primary', 'ny-backup'];
const TARGETS_FILE = path.join(__dirname, 'targets.json');
const STATE_FILE = path.join(__dirname, 'state.json');
const LOCK_FILE = path.join(__dirname, '.send.lock');

const INCLUDE_GROUPS = true;
const INCLUDE_DIRECT = true;

const MAX_ATTEMPTS = 3;
const BASE_RETRY_MS = 5000;
const MIN_DELAY_SEC = 15;
const MAX_DELAY_SEC = 40;
const BATCH_SIZE = Number(process.env.BATCH_SIZE || 10);
const BATCH_PAUSE_MS = Number(process.env.BATCH_PAUSE_MIN || 10) * 60 * 1000;
const STALE_LOCK_MS = 6 * 60 * 60 * 1000;
const ACK_WAIT_MS = Number(process.env.ACK_WAIT_MS || 15000);
// ----------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const ts = () => new Date().toISOString();

function logDbg(scope, msg, extra) {
  if (extra !== undefined) {
    console.log(`[${ts()}][DBG][${scope}] ${msg}`, extra);
  } else {
    console.log(`[${ts()}][DBG][${scope}] ${msg}`);
  }
}

function writeAtomic(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
  logDbg('IO', `Wrote ${path.basename(filePath)} atomically`);
}

function acquireLock() {
  if (fs.existsSync(LOCK_FILE)) {
    try {
      const lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      const age = Date.now() - (lock.ts || 0);
      let alive = false;
      try {
        process.kill(lock.pid, 0);
        alive = true;
      } catch (_) {}
      logDbg('LOCK', 'Existing lock found', { pid: lock.pid, ageMs: age, alive });
      if (alive && age < STALE_LOCK_MS) {
        throw new Error(`Another run is active (pid=${lock.pid}). Delete ${LOCK_FILE} if stale.`);
      }
      console.warn(`Reclaiming stale lock from pid=${lock.pid}`);
    } catch (e) {
      if (e.message.startsWith('Another run')) throw e;
      logDbg('LOCK', 'Corrupt lock file; reclaiming', e.message);
    }
  }
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  logDbg('LOCK', `Acquired lock pid=${process.pid}`);
}

function releaseLock() {
  if (fs.existsSync(LOCK_FILE)) {
    fs.unlinkSync(LOCK_FILE);
    logDbg('LOCK', 'Released lock');
  }
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) {
    logDbg('STATE', 'No state.json found; starting fresh');
    return { updatedAt: null, targets: {} };
  }
  const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  logDbg('STATE', `Loaded ${Object.keys(parsed.targets || {}).length} targets from state.json`);
  return parsed;
}

function isPermanentError(err) {
  const msg = (err && err.message ? err.message : '').toLowerCase();
  return (
    msg.includes('not a participant') ||
    msg.includes('read only') ||
    msg.includes('admins') ||
    msg.includes('no lid') ||
    msg.includes('invalid wid')
  );
}

function isActiveGroup(chat, meWid) {
  if (!chat.isGroup || chat.id._serialized === 'status@broadcast') return false;
  if (chat.isReadOnly) return false;
  const meta = chat.groupMetadata || {};
  if (meta.left || meta.announce) return false;
  if (Array.isArray(meta.participants) && meta.participants.length > 0 && meWid) {
    const inside = meta.participants.some(
      (p) => p.id?._serialized === meWid || p.id?.user === meWid.split('@')[0]
    );
    if (!inside) return false;
  }
  return true;
}

function buildClient(clientId) {
  return new Client({
    authStrategy: new LocalAuth({ clientId, dataPath: SESSION_DIR }),
    puppeteer: {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
      ],
    },
  });
}

async function resolveTargetId(client, clientId, rawId, fallbackChat) {
  const digits = String(rawId || '').replace(/\D/g, '');
  let numberId = null;

  if (digits) {
    try {
      numberId = await client.getNumberId(digits);
      logDbg(clientId, `getNumberId(${digits})`, numberId);
    } catch (e) {
      logDbg(clientId, `getNumberId(${digits}) threw`, e.message);
    }
  }

  if (numberId && numberId._serialized) {
    return { target: numberId._serialized, resolvedId: numberId._serialized, source: 'getNumberId' };
  }
  if (fallbackChat && fallbackChat.id && fallbackChat.id._serialized) {
    return { target: fallbackChat, resolvedId: fallbackChat.id._serialized, source: 'chatObj' };
  }
  return { target: rawId, resolvedId: rawId, source: 'rawFallback' };
}

async function sendMediaAndWaitAck(client, clientId, target, media, caption, timeoutMs = ACK_WAIT_MS) {
  let sentMsg = null;
  let ackPromise = null;
  let resolveAck = null;

  const ackListener = (msg, ack) => {
    if (!msg.fromMe) return;
    logDbg(clientId, 'message_ack', {
      id: msg.id?._serialized,
      to: msg.to,
      ack,
    });
    if (sentMsg && msg.id?._serialized === sentMsg.id?._serialized && ack >= 1 && resolveAck) {
      resolveAck(ack);
    }
  };

  client.on('message_ack', ackListener);

  try {
    ackPromise = new Promise((resolve) => {
      resolveAck = resolve;
      setTimeout(() => resolve(null), timeoutMs);
    });

    const t0 = Date.now();
    sentMsg = await client.sendMessage(target, media, { caption });
    logDbg(clientId, `sendMessage resolved in ${Date.now() - t0}ms`, {
      id: sentMsg?.id?._serialized,
      to: sentMsg?.to,
      ack: sentMsg?.ack,
      hasMedia: sentMsg?.hasMedia,
      type: sentMsg?.type,
    });

    let finalAck = sentMsg?.ack >= 1 ? sentMsg.ack : null;
    if (finalAck === null) {
      finalAck = await ackPromise;
    }

    await sleep(2000);
    return { sentMsg, finalAck };
  } finally {
    client.removeListener('message_ack', ackListener);
  }
}

async function runWithSession(clientId, state, media) {
  return new Promise((resolve, reject) => {
    const client = buildClient(clientId);
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      logDbg(clientId, 'finish()', { err: err ? err.message : null, hasValue: Boolean(value) });
      client.destroy()
        .catch((dErr) => logDbg(clientId, 'destroy() error', dErr.message))
        .finally(() => (err ? reject(err) : resolve(value)));
    };

    client.on('loading_screen', (percent, message) =>
      logDbg(clientId, `loading_screen ${percent}%`, message)
    );
    client.on('authenticated', () => logDbg(clientId, 'authenticated'));
    client.on('change_state', (cState) => logDbg(clientId, 'change_state', cState));

    client.on('qr', (qr) => {
      console.log(`[${clientId}] Scan QR code:`);
      qrcode.generate(qr, { small: true });
    });

    client.on('auth_failure', (msg) => finish(new Error(`AUTH_FAIL:${msg}`)));
    client.on('disconnected', (reason) => finish(new Error(`DISCONNECTED:${reason}`)));

    client.on('message_create', (msg) => {
      if (msg.fromMe) {
        logDbg(clientId, 'message_create (fromMe)', {
          id: msg.id?._serialized,
          to: msg.to,
          type: msg.type,
          ack: msg.ack,
        });
      }
    });

    client.on('ready', async () => {
      try {
        const meWid = client.info?.wid?._serialized;
        logDbg(clientId, 'ready', {
          wid: meWid,
          lid: client.info?.lid?._serialized,
          platform: client.info?.platform,
        });

        const [contacts, chats] = await Promise.all([client.getContacts(), client.getChats()]);
        logDbg(clientId, `Fetched ${contacts.length} contacts and ${chats.length} chats`);

        // Strictly saved phonebook contacts on WhatsApp (no unsaved/random DMs)
        const savedContacts = contacts.filter(
          (c) => c.isUser && c.isWAContact && c.isMyContact && !c.isMe && c.id?._serialized
        );
        const savedContactIds = new Set(savedContacts.map((c) => c.id._serialized));

        const chatById = new Map();
        const groups = [];

        for (const chat of chats) {
          const id = chat.id._serialized;
          chatById.set(id, chat);
          if (chat.isGroup && INCLUDE_GROUPS && isActiveGroup(chat, meWid)) {
            groups.push({ id, kind: 'GROUP', name: chat.name || id, chat });
          }
        }

        const directTargets = [];
        if (INCLUDE_DIRECT) {
          for (const c of savedContacts) {
            const id = c.id._serialized;
            const chat = chatById.get(id) || null;
            directTargets.push({
              id,
              kind: chat ? 'DM' : 'CONTACT',
              name: c.name || c.pushname || c.number || id,
              chat,
            });
          }
        }

        const allTargets = [...directTargets, ...groups];

        console.log(`\n=== [${clientId}] Discovered ===`);
        console.log(`Saved WhatsApp contacts: ${directTargets.length}`);
        directTargets.forEach((t, i) => console.log(`  DM ${i + 1}. ${t.name} (${t.id})`));

        console.log(`Active groups (group chat only, no member fan-out): ${groups.length}`);
        groups.forEach((g, i) => console.log(`  GRP ${i + 1}. ${g.name} (${g.id})`));

        writeAtomic(TARGETS_FILE, {
          updatedAt: ts(),
          contacts: directTargets.map(({ id, kind, name }) => ({ id, kind, name })),
          groups: groups.map(({ id, kind, name }) => ({ id, kind, name })),
        });

        for (const item of allTargets) {
          if (!state.targets[item.id]) {
            state.targets[item.id] = {
              kind: item.kind,
              name: item.name,
              status: 'pending',
              attempts: 0,
              lastError: null,
              sentAt: null,
            };
          }
        }
        state.updatedAt = ts();
        writeAtomic(STATE_FILE, state);

        if (DRY_RUN) {
          console.log('\nDRY_RUN=true: printed all targets; sending ONLY to TEST_CONTACT.');
          if (!TEST_CONTACT_RAW) {
            console.warn('TEST_CONTACT is empty in .env — skipping test send.');
            return finish(null, { completed: true });
          }

          if (meWid && meWid.startsWith(TEST_CONTACT_RAW)) {
            console.warn('NOTE: TEST_CONTACT matches your own logged-in account (self-chat / Message Yourself).');
          }

          const existing = allTargets.find(
            (t) => t.id === TEST_CONTACT_ID || t.id.startsWith(`${TEST_CONTACT_RAW}@`)
          );
          if (!savedContactIds.has(TEST_CONTACT_ID) && !(meWid && meWid.startsWith(TEST_CONTACT_RAW))) {
            console.warn(`NOTE: ${TEST_CONTACT_ID} is not in savedContactIds; sending anyway for DRY_RUN test.`);
          }

          const resolved = await resolveTargetId(
            client,
            clientId,
            TEST_CONTACT_ID,
            existing ? existing.chat : null
          );
          const { sentMsg, finalAck } = await sendMediaAndWaitAck(
            client,
            clientId,
            resolved.target,
            media,
            CAPTION
          );

          console.log(
            `Test image sent to ${resolved.resolvedId} (ack=${finalAck ?? 'timeout'}, id=${sentMsg?.id?._serialized || 'n/a'}, not marked in state.json).`
          );
          return finish(null, { completed: true });
        }

        const queue = allTargets.filter((d) => {
          const rec = state.targets[d.id];
          if (rec.status === 'sent' || rec.status === 'skipped') return false;
          return rec.attempts < MAX_ATTEMPTS;
        });

        console.log(`\nQueue to send: ${queue.length}`);
        let sentInSession = 0;

        for (let i = 0; i < queue.length; i++) {
          const item = queue[i];
          const rec = state.targets[item.id];
          let delivered = false;

          while (rec.attempts < MAX_ATTEMPTS && !delivered) {
            rec.attempts += 1;
            try {
              const resolved = item.kind === 'GROUP'
                ? { target: item.chat || item.id, resolvedId: item.id, source: 'group' }
                : await resolveTargetId(client, clientId, item.id, item.chat);

              logDbg(clientId, `Sending (${i + 1}/${queue.length}) to ${resolved.resolvedId} via ${resolved.source}`);
              const { sentMsg, finalAck } = await sendMediaAndWaitAck(
                client,
                clientId,
                resolved.target,
                media,
                CAPTION
              );

              rec.status = 'sent';
              rec.sentAt = ts();
              rec.lastError = null;
              rec.lastAck = finalAck;
              rec.lastMsgId = sentMsg?.id?._serialized || null;
              delivered = true;
              sentInSession += 1;
              console.log(`(${i + 1}/${queue.length}) SENT [${item.kind}] ${item.name} (ack=${finalAck ?? 'timeout'})`);
            } catch (err) {
              rec.lastError = err.message;
              if (isPermanentError(err)) {
                rec.status = 'skipped';
                console.warn(`(${i + 1}/${queue.length}) SKIPPED ${item.name}: ${err.message}`);
                break;
              }
              rec.status = 'failed';
              console.error(`(${i + 1}/${queue.length}) ERR attempt ${rec.attempts} ${item.name}: ${err.message}`);
              if (rec.attempts < MAX_ATTEMPTS) {
                await sleep(BASE_RETRY_MS * 2 ** (rec.attempts - 1));
              }
            }
            state.updatedAt = ts();
            writeAtomic(STATE_FILE, state);
          }

          if (i < queue.length - 1) {
            if (BATCH_SIZE > 0 && sentInSession > 0 && sentInSession % BATCH_SIZE === 0) {
              const mins = (BATCH_PAUSE_MS / 60000).toFixed(1);
              console.log(`   Batch of ${BATCH_SIZE} sent — taking a ${mins} min break...`);
              await sleep(BATCH_PAUSE_MS);
            } else {
              const waitSec = randInt(MIN_DELAY_SEC, MAX_DELAY_SEC);
              console.log(`   Sleeping ${waitSec}s...`);
              await sleep(waitSec * 1000);
            }
          }
        }

        finish(null, { completed: true });
      } catch (err) {
        finish(err);
      }
    });

    logDbg(clientId, 'Calling client.initialize()');
    client.initialize().catch((err) => {
      logDbg(clientId, 'initialize() rejected', err.message);
      finish(err);
    });
  });
}

(async () => {
  acquireLock();
  const state = loadState();

  const fileExists = fs.existsSync(IMAGE_PATH);
  const fileBytes = fileExists ? fs.statSync(IMAGE_PATH).size : -1;
  logDbg('BOOT', 'Config summary', {
    IMAGE_PATH,
    fileExists,
    fileBytes,
    captionLen: CAPTION.length,
    DRY_RUN,
    TEST_CONTACT_RAW,
    TEST_CONTACT_ID,
    BATCH_SIZE,
    BATCH_PAUSE_MS,
    ACK_WAIT_MS,
  });

  if (!fileExists) {
    releaseLock();
    throw new Error(`Image file not found: ${IMAGE_PATH}`);
  }

  const media = MessageMedia.fromFilePath(IMAGE_PATH);
  logDbg('BOOT', 'Media loaded', {
    mimetype: media.mimetype,
    filename: media.filename,
    base64Len: media.data ? media.data.length : 0,
  });

  try {
    for (const clientId of CLIENT_IDS) {
      try {
        logDbg('MAIN', `Starting session ${clientId}`);
        await runWithSession(clientId, state, media);
        break;
      } catch (err) {
        console.error(`Session ${clientId} failed: ${err.message}`);
        const isAuth = err.message.startsWith('AUTH_FAIL:') || err.message.startsWith('DISCONNECTED:');
        if (!isAuth) throw err;
        console.log('Failing over to next session...');
      }
    }
  } finally {
    releaseLock();
  }
})();