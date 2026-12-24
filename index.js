const express = require('express');
const TelegramBot = require('node-telegram-bot-api');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  BufferJSON,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  Browsers,
  generateWAMessageFromContent,
  proto
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { MongoClient } = require('mongodb');

// ================= ENV =================
const TG_TOKEN = process.env.TELEGRAM_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID ? String(process.env.ADMIN_ID) : null;
const MONGODB_URI = process.env.MONGODB_URI || null;

if (!TG_TOKEN) {
  console.error('❌ TELEGRAM_TOKEN não configurado.');
  process.exit(1);
}

// ================= SERVIDOR RENDER =================
const app = express();
app.get('/', (_, res) => res.send('Bot Online'));
app.get('/health', (_, res) => res.json({ ok: true }));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Rodando na porta ' + PORT));

const tg = new TelegramBot(TG_TOKEN, { polling: true });

// ================= MONGO CONEXÃO =================
let mongoClientPromise = null;

async function getMongoDb() {
  if (!MONGODB_URI) return null;
  if (!mongoClientPromise) {
    const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    mongoClientPromise = client.connect()
      .then(() => client.db('zapbot'))
      .catch((err) => {
        console.error('Mongo erro:', err.message);
        mongoClientPromise = null;
        return null;
      });
  }
  return mongoClientPromise;
}

// ================= AUTH STATE (MONGO OU ARQUIVO) =================
async function getAuthState() {
  const mongoDb = await getMongoDb();

  if (mongoDb) {
    const col = mongoDb.collection('wa_auth');

    const readData = async (key) => {
      const doc = await col.findOne({ _id: key });
      if (!doc) return null;
      try {
        return JSON.parse(doc.data, BufferJSON.reviver);
      } catch {
        return null;
      }
    };

    const writeData = async (key, value) => {
      const data = JSON.stringify(value, BufferJSON.replacer);
      await col.updateOne(
        { _id: key },
        { $set: { data } },
        { upsert: true }
      );
    };

    const removeData = async (key) => {
      await col.deleteOne({ _id: key });
    };

    let creds = await readData('creds');
    if (!creds) {
      creds = initAuthCreds();
      await writeData('creds', creds);
    }

    const state = {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(ids.map(async (id) => {
            const key = `${type}-${id}`;
            let value = await readData(key);
            if (type === 'app-state-sync-key' && value) {
              try {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              } catch {}
            }
            data[id] = value;
          }));
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? writeData(key, value) : removeData(key));
            }
          }
          await Promise.all(tasks);
        }
      }
    };

    const saveCreds = async () => {
      await writeData('creds', state.creds);
    };

    return { state, saveCreds, isMongo: true };
  }

  // Fallback arquivo local (Render free pode apagar ao reiniciar)
  const { state, saveCreds } = await useMultiFileAuthState('./auth');
  return { state, saveCreds, isMongo: false };
}

async function clearAuth() {
  const mongoDb = await getMongoDb();
  if (mongoDb) {
    await mongoDb.collection('wa_auth').deleteMany({});
  }
  try {
    if (fs.existsSync('./auth')) {
      fs.rmSync('./auth', { recursive: true, force: true });
    }
  } catch {}
}

// ================= DADOS =================
const DB_FILE = './data.json';

function makeStock(prefix, count) {
  const arr = [];
  for (let i = 1; i <= count; i++) {
    arr.push({
      email: `${prefix}${i}@conta.com`,
      senha: `${prefix}${i}123`,
      link: `https://exemplo.com/ativar/${prefix}${i}`
    });
  }
  return arr;
}

let db = {
  users: {},
  orders: [],
  settings: {
    minPix: 5.0,
    maxPix: 500.0,
    bonusInicial: 1.0,
    timeoutBonusMs: 80000,
    timeoutCompraMs: 5 * 60 * 1000
  },
  products: [
    { id: 'steam', nome: 'STEAM (JOGOS ALEATÓRIOS)', preco: 4.0, estoque: makeStock('steam', 13) },
    { id: 'tidal_familia', nome: 'TIDAL MUSIC (FAMÍLIA)', preco: 4.0, estoque: makeStock('tidalf', 3) },
    { id: 'tidal_individual', nome: 'TIDAL MUSIC (INDIVIDUAL)', preco: 4.0, estoque: makeStock('tidali', 6) },
    { id: 'viki_plus', nome: 'VIKI RAKUTEN (PLUS)', preco: 4.0, estoque: makeStock('vikip', 12) },
    { id: 'viki_standard', nome: 'VIKI RAKUTEN (STANDART)', preco: 4.0, estoque: makeStock('vikis', 4) },
    { id: 'youtube', nome: 'YOUTUBE PREMIUM (LINK DE CONVITE)', preco: 8.0, estoque: makeStock('yt', 4) },
    { id: 'amazon', nome: 'AMAZON MUSIC', preco: 4.0, estoque: makeStock('amz', 3) },
    { id: 'audible', nome: 'AUDIBLE [AUDIOLIVROS]', preco: 4.0, estoque: makeStock('aud', 10) },
    { id: 'brainly', nome: 'BRAINLY PLUS', preco: 4.0, estoque: makeStock('brl', 10) },
    { id: 'oldflix', nome: 'OLDFLIX', preco: 4.0, estoque: makeStock('old', 39) },
    { id: 'prime', nome: 'PRIME VIDEO', preco: 4.0, estoque: makeStock('prv', 3) },
    { id: 'record', nome: 'RECORD PLUS', preco: 4.0, estoque: makeStock('rec', 20) }
  ]
};

async function loadData() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const lido = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db = { ...db, ...lido };
    }
  } catch (e) {
    console.log('loadData local erro:', e.message);
  }

  const mongoDb = await getMongoDb();
  if (mongoDb) {
    try {
      const doc = await mongoDb.collection('bot_data').findOne({ _id: 'main' });
      if (doc) {
        delete doc._id;
        db = { ...db, ...doc };
      }
    } catch (e) {
      console.log('loadData mongo erro:', e.message);
    }
  }
}

async function saveData() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch {}

  const mongoDb = await getMongoDb();
  if (mongoDb) {
    try {
      await mongoDb.collection('bot_data').updateOne(
        { _id: 'main' },
        { $set: { ...db } },
        { upsert: true }
      );
    } catch (e) {
      console.log('saveData mongo erro:', e.message);
    }
  }
}

// ================= ESTADOS =================
const estados = {};
const menuCache = {};
const listCache = {};
const paginasCatalogo = {};

function limparEstado(numero) {
  if (estados[numero]?.timer) clearTimeout(estados[numero].timer);
  delete estados[numero];
}

function getUser(num) {
  const numero = String(num).replace(/\D/g, '');
  if (!db.users[numero]) {
    db.users[numero] = {
      numero,
      nome: 'Usuário',
      saldo: 0,
      bonus: db.settings.bonusInicial,
      cargo: 'USUARIO',
      indicador: 'direto',
      criadoEm: Date.now()
    };
  }
  return db.users[numero];
}

function fmt(v) {
  return Number(v || 0).toFixed(2).replace('.', ',');
}

function arredondar(v) {
  return Math.round((Number(v) + Number.EPSILON) * 100) / 100;
}

function normalizeNumber(raw) {
  let n = String(raw || '').replace(/\D/g, '');
  // Brasil: DDD + número (10 ou 11 dígitos) -> adiciona 55
  if ((n.length === 10 || n.length === 11) && !n.startsWith('55')) {
    n = '55' + n;
  }
  return n;
}

// ================= CONEXÃO WHATSAPP =================
let sock = null;
let conectado = false;
let pareando = false;
let iniciando = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let manualClose = false;
let lastPairInfo = { numero: null, chatId: null };

async function conectarWhats({ numero = null, chatId = null, pedirCodigo = false } = {}) {
  if (iniciando) return;
  iniciando = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  manualClose = false;

  if (sock) {
    const old = sock;
    sock = null;
    try {
      old.ev.removeAllListeners();
      old.end(new Error('Reiniciando conexão'));
    } catch {}
  }

  try {
    const { state, saveCreds } = await getAuthState();
    const { version } = await fetchLatestBaileysVersion();
    const logger = pino({ level: 'silent' });

    const currentSock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      printQRInTerminal: false,
      logger,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: true,
      syncFullHistory: false
    });

    sock = currentSock;
    iniciando = false;

    lastPairInfo = {
      numero: numero || lastPairInfo.numero,
      chatId: chatId || lastPairInfo.chatId
    };

    currentSock.ev.on('creds.update', saveCreds);

    // Pedir código apenas se não estiver registrado
    if (pedirCodigo && numero && !currentSock.authState.creds.registered) {
      pareando = true;

      setTimeout(async () => {
        try {
          if (sock !== currentSock) return;
          if (currentSock.authState.creds.registered) {
            pareando = false;
            return;
          }

          const codigo = await currentSock.requestPairingCode(numero);
          pareando = false;

          if (chatId) {
            tg.sendMessage(
              chatId,
`🔑 *Código de pareamento:* \`${codigo}\`

📱 Número usado: *${numero}*

Abra o WhatsApp → Configurações → Dispositivos Conectados → Conectar com número de telefone → digite o código acima.

⚠️ Se expirar ou der erro, envie /pair NOVAMENTE.`,
              { parse_mode: 'Markdown' }
            );
          }
        } catch (err) {
          pareando = false;
          if (chatId) {
            tg.sendMessage(chatId, '❌ Erro ao gerar código: ' + err.message);
          }
        }
      }, 3000);
    } else {
      pareando = false;
    }

    currentSock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === 'open') {
        conectado = true;
        pareando = false;
        iniciando = false;
        reconnectAttempts = 0;
        await saveData();

        if (lastPairInfo.chatId) {
          tg.sendMessage(lastPairInfo.chatId, '✅ WhatsApp conectado com sucesso!');
        } else if (ADMIN_ID) {
          tg.sendMessage(ADMIN_ID, '✅ WhatsApp reconectado com sucesso!');
        }
      }

      if (connection === 'close') {
        conectado = false;
        const statusCode =
          lastDisconnect?.error?.output?.statusCode ||
          lastDisconnect?.error?.statusCode;

        console.log('Conexão fechada. Código:', statusCode);

        if (manualClose) return;

        // 515 = restartRequired logo após pareamento: reconecta sem pedir código
        if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          reconnectTimer = setTimeout(() => {
            conectarWhats({
              numero: lastPairInfo.numero,
              chatId: lastPairInfo.chatId,
              pedirCodigo: false
            });
          }, 1200);
          return;
        }

        // 401 = logout/sessão inválida
        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          pareando = false;
          await clearAuth();
          if (lastPairInfo.chatId) {
            tg.sendMessage(
              lastPairInfo.chatId,
              '❌ Sessão encerrada. Envie /pair NUMERO para gerar um novo código.'
            );
          }
          return;
        }

        // 440 = substituído por outro dispositivo
        if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
          pareando = false;
          if (lastPairInfo.chatId) {
            tg.sendMessage(
              lastPairInfo.chatId,
              '⚠️ Conexão substituída por outro dispositivo. Envie /pair NUMERO se quiser reconectar aqui.'
            );
          }
          return;
        }

        // Quedas normais: reconecta se já estiver registrado
        if (currentSock.authState?.creds?.registered) {
          reconnectAttempts++;
          const delay = Math.min(30000, 2500 * reconnectAttempts);

          if (reconnectAttempts === 1 && lastPairInfo.chatId) {
            tg.sendMessage(lastPairInfo.chatId, '🔄 Conexão caiu. Tentando reconectar automaticamente...');
          }

          reconnectTimer = setTimeout(() => {
            conectarWhats({
              numero: lastPairInfo.numero,
              chatId: lastPairInfo.chatId,
              pedirCodigo: false
            });
          }, delay);
        } else {
          pareando = false;
          if (lastPairInfo.chatId) {
            tg.sendMessage(
              lastPairInfo.chatId,
              `⚠️ Conexão fechada (${statusCode || 'sem código'}). Envie /pair NUMERO para reconectar.`
            );
          }
        }
      }
    });

    currentSock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const m of messages) {
        if (!m?.message || m.key.fromMe) continue;

        const jid = m.key.remoteJid;
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@broadcast')) continue;

        const numeroMsg = jid.split('@')[0].split(':')[0];
        const user = getUser(numeroMsg);

        const texto = extractText(m);
        const botaoId = extractButtonId(m);
        const listaId = extractListId(m);

        await router(numeroMsg, jid, user, texto, botaoId, listaId);
      }
    });
  } catch (err) {
    iniciando = false;
    pareando = false;
    console.error('Erro ao conectar:', err);
    if (chatId) tg.sendMessage(chatId, '❌ Erro ao iniciar conexão: ' + err.message);
  }
}

// ================= EXTRAIR DADOS DA MENSAGEM =================
function extractText(m) {
  const msg = m.message;
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  ).trim();
}

function extractButtonId(m) {
  const msg = m.message;
  let raw =
    msg.buttonsResponseMessage?.selectedButtonId ||
    msg.templateButtonReplyMessage?.selectedId ||
    msg.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
    null;

  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    return parsed.id || parsed.buttonId || raw;
  } catch {
    return raw;
  }
}

function extractListId(m) {
  const msg = m.message;
  const direct =
    msg.listResponseMessage?.singleSelectReply?.selectedRowId ||
    msg.listResponseMessage?.singleSelectReply?.selectedRowId;
  if (direct) return direct;

  try {
    const raw = msg.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
    if (raw) {
      const parsed = JSON.parse(raw);
      return parsed.selectedRowId || parsed.id || null;
    }
  } catch {}
  return null;
}

// ================= ENVIO =================
async function safeSend(jid, content) {
  try {
    if (!sock) throw new Error('Socket não conectado');
    return await sock.sendMessage(jid, content);
  } catch (e) {
    console.log('safeSend erro:', e.message);
  }
}

async function sendButtons(jid, text, footer, buttons, numero = null) {
  if (numero && Array.isArray(buttons)) {
    menuCache[numero] = buttons;
  }

  try {
    if (!sock) throw new Error('Sem socket');

    const msg = generateWAMessageFromContent(
      jid,
      {
        buttonsMessage: {
          contentText: text,
          footerText: footer || '',
          headerType: 1,
          buttons: buttons.map((b) => ({
            buttonId: b.id,
            buttonText: { displayText: b.text },
            type: 1
          }))
        }
      },
      { userJid: sock.user?.id }
    );

    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
    return true;
  } catch (e) {
    const linhas = buttons.map((b, i) => `${i + 1}️⃣ ${b.text}`).join('\n');
    await safeSend(jid, {
      text: `${text}\n\n${footer ? footer + '\n\n' : ''}${linhas}\n\nResponda com o número da opção.`
    });
    return false;
  }
}

async function sendList(jid, title, description, buttonText, sections, numero = null) {
  if (numero) {
    const flat = [];
    for (const sec of sections) {
      for (const row of sec.rows) {
        flat.push({ id: row.rowId, text: row.title, description: row.description });
      }
    }
    listCache[numero] = flat;
  }

  try {
    if (!sock) throw new Error('Sem socket');

    const msg = generateWAMessageFromContent(
      jid,
      {
        listMessage: {
          title,
          description,
          buttonText,
          footerText: 'Toque para selecionar um item.',
          listType: 1,
          sections
        }
      },
      { userJid: sock.user?.id }
    );

    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
    return true;
  } catch (e) {
    const flat = listCache[numero] || [];
    const linhas = flat.map((it, i) => {
      const desc = it.description ? ` — ${it.description}` : '';
      return `${i + 1}️⃣ *${it.text}*${desc}`;
    }).join('\n');

    await safeSend(jid, {
      text: `${title}\n\n${description}\n\n${linhas}\n\nResponda com o número do item.`
    });
    return false;
  }
}

// ================= ROUTER =================
async function router(numero, jid, user, texto, botaoId, listaId) {
  const st = estados[numero];
  const lower = texto.toLowerCase();

  // ===== AGUARDANDO VALOR PIX =====
  if (st?.tipo === 'AGUARDANDO_VALOR_PIX') {
    if (['menu', 'cancelar', 'sair', '0'].includes(lower)) {
      limparEstado(numero);
      await safeSend(jid, { text: '❌ Operação cancelada.' });
      return enviarMenu(jid, user);
    }
    if (botaoId || listaId) return avisoValorInvalidoPix(jid);
    return processarValorPix(numero, jid, user, texto);
  }

  // ===== AGUARDANDO CONVERSÃO BÔNUS =====
  if (st?.tipo === 'AGUARDANDO_CONVERSAO_BONUS') {
    if (['menu', 'cancelar', 'sair', '0'].includes(lower)) {
      limparEstado(numero);
      await safeSend(jid, { text: '❌ Conversão cancelada.' });
      return enviarMenu(jid, user);
    }
    if (botaoId || listaId) return avisoConversaoInvalida(jid);
    return processarConversaoBonus(numero, jid, user, texto);
  }

  // ===== CONFIRMANDO COMPRA =====
  if (st?.tipo === 'CONFIRMANDO_COMPRA') {
    if (botaoId) return handleBotao(numero, jid, user, botaoId);
    if (/^(1|sim|s|confirmar|confirmo)$/i.test(lower)) return confirmarCompra(numero, jid, user);
    if (/^(2|nao|não|n|cancelar)$/i.test(lower)) return cancelarCompra(numero, jid, user);
    if (lower === 'menu') {
      limparEstado(numero);
      return enviarMenu(jid, user);
    }
    return safeSend(jid, { text: '⚠️ Responda *1* para Confirmar ou *2* para Cancelar.' });
  }

  // ===== CONFIRMANDO CONVERSÃO =====
  if (st?.tipo === 'CONFIRMANDO_CONVERSAO') {
    if (botaoId) return handleBotao(numero, jid, user, botaoId);
    if (/^(1|sim|s|confirmar|confirmo)$/i.test(lower)) return confirmarConversao(numero, jid, user);
    if (/^(2|nao|não|n|cancelar)$/i.test(lower)) return cancelarConversao(numero, jid, user);
    if (lower === 'menu') {
      limparEstado(numero);
      return enviarMenu(jid, user);
    }
    return safeSend(jid, { text: '⚠️ Responda *1* para Confirmar ou *2* para Cancelar.' });
  }

  // ===== MENU =====
  if (['oi', 'olá', 'ola', 'menu', 'inicio', 'início', 'start'].includes(lower)) {
    return enviarMenu(jid, user);
  }

  // ===== BOTÕES =====
  if (botaoId) return handleBotao(numero, jid, user, botaoId);

  // ===== LISTAS =====
  if (listaId) return handleLista(numero, jid, user, listaId);

  // ===== FALLBACK NUMÉRICO =====
  if (/^\d+$/.test(texto)) {
    const idx = parseInt(texto, 10) - 1;

    if (menuCache[numero]?.[idx]) {
      return handleBotao(numero, jid, user, menuCache[numero][idx].id);
    }

    if (listCache[numero]?.[idx]) {
      return handleLista(numero, jid, user, listCache[numero][idx].id);
    }
  }

  // ===== PIX GERADO: menu/cancelar =====
  if (st?.tipo === 'PIX_GERADO' && ['menu', 'cancelar'].includes(lower)) {
    limparEstado(numero);
    return enviarMenu(jid, user);
  }

  return enviarMenu(jid, user);
}

// ================= MENU PRINCIPAL =================
async function enviarMenu(jid, user) {
  await sendButtons(
    jid,
`🫡 *BEM-VINDO(A)!*
━━━━━━━━━━━━━━━━━━━━
👤 *NÚMERO:* ${user.numero}
💰 *SALDO:* R$ ${fmt(user.saldo)}
🎁 *BÔNUS:* R$ ${fmt(user.bonus)}
━━━━━━━━━━━━━━━━━━━━

🚀 *STREAMINGS COM PREÇO DE REVENDA!*
Acesse contas de diversos serviços com preços especiais para uso próprio ou revenda. 💰

⚠️ *Reembolso somente em saldo.*

━━━━━━━━━━━━━━━━━━━━
👇 *Escolha uma opção abaixo para começar:*`,
    'Toque em uma opção abaixo',
    [
      { id: 'btn_saldo', text: '💸 Adicionar Saldo' },
      { id: 'btn_servicos', text: '🛍️ Assinaturas Premium' },
      { id: 'btn_conta', text: '👤 Minha conta' },
      { id: 'btn_associado', text: '💼 Área do Associado' },
      { id: 'btn_suporte', text: '🆘 Contato do Suporte' },
      { id: 'btn_criador', text: '👨‍💻 Criador' }
    ],
    user.numero
  );
}

// ================= BOTÕES =================
async function handleBotao(numero, jid, user, id) {
  if (!id) return enviarMenu(jid, user);

  if (id === 'btn_saldo') return enviarMenuPix(jid, user);
  if (id === 'btn_servicos') return enviarCatalogo(jid, user);
  if (id === 'btn_conta') return enviarConta(jid, user);
  if (id === 'btn_associado') return enviarAssociado(jid, user);
  if (id === 'btn_suporte') return enviarSuporte(jid, user);
  if (id === 'btn_criador') return enviarCriador(jid, user);
  if (id === 'btn_menu') return enviarMenu(jid, user);

  if (id === 'btn_minhas_compras') return enviarMinhasCompras(jid, user);
  if (id === 'btn_resgatar') return iniciarResgate(jid, user);

  if (id.startsWith('pix_')) return escolherPix(numero, jid, user, id);
  if (id === 'btn_pix_copiar') return copiarPix(numero, jid, user);
  if (id === 'btn_pix_pago') return confirmarPix(numero, jid, user);

  if (id.startsWith('confirmar_compra_')) return confirmarCompra(numero, jid, user);
  if (id.startsWith('cancelar_compra_')) return cancelarCompra(numero, jid, user);

  if (id === 'conf_conv_sim') return confirmarConversao(numero, jid, user);
  if (id === 'conf_conv_nao') return cancelarConversao(numero, jid, user);

  if (id.startsWith('ativar_')) return acaoAtivar(jid, id);
  if (id.startsWith('copiar_email_')) return acaoCopiar(jid, id, 'email');
  if (id.startsWith('copiar_senha_')) return acaoCopiar(jid, id, 'senha');

  if (id.startsWith('item_') || id.startsWith('cat_')) {
    return handleLista(numero, jid, user, id);
  }

  return enviarMenu(jid, user);
}

// ================= PIX =================
async function enviarMenuPix(jid, user) {
  await sendButtons(
    jid,
`💸 *MENU DE OPÇÕES DE PIX* 💸
━━━━━━━━━━━━━━━━

Escolha um dos valores disponíveis para recarregar sua conta ou selecione *"Digite outro valor"* para inserir um valor personalizado.

👇 *Selecione uma opção abaixo:*`,
    'Selecione uma opção',
    [
      { id: 'pix_5', text: '💠 PIX R$ 5,00' },
      { id: 'pix_8', text: '💠 PIX R$ 8,00' },
      { id: 'pix_20', text: '💠 PIX R$ 20,00' },
      { id: 'pix_outro', text: '✏️ Digite outro valor' }
    ],
    user?.numero
  );
}

async function escolherPix(numero, jid, user, id) {
  const mapa = { pix_5: 5, pix_8: 8, pix_20: 20 };

  if (id === 'pix_outro') {
    limparEstado(numero);
    estados[numero] = { tipo: 'AGUARDANDO_VALOR_PIX' };
    return safeSend(jid, {
      text:
`╭━━━〔 ✏️ *VALOR PERSONALIZADO* 〕━━━╮
┃
┃ 💬 Digite abaixo o valor exato
┃ que deseja recarregar.
┃
┃ 📌 Exemplo: *15,50*
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`
    });
  }

  const valor = mapa[id];
  if (!valor) return enviarMenuPix(jid, user);
  return gerarPix(jid, user, valor);
}

async function processarValorPix(numero, jid, user, texto) {
  const valor = parseFloat(String(texto).replace(',', '.'));
  const min = db.settings.minPix;
  const max = db.settings.maxPix;

  if (!Number.isFinite(valor) || isNaN(valor) || valor <= 0) {
    return safeSend(jid, {
      text: `⚠️ *Valor inválido!*\n\nDigite apenas números. Exemplo: *15,50*`
    });
  }

  if (valor < min) {
    return safeSend(jid, {
      text:
`❌ *VALOR ABAIXO DO MÍNIMO!*
━━━━━━━━━━━━━━━━
⚠️ O valor mínimo para recarga é *R$ ${fmt(min)}*.

👉 *Digite agora o valor exato* a partir de *R$ ${fmt(min)}* para continuar.`
    });
  }

  if (valor > max) {
    return safeSend(jid, {
      text:
`❌ *VALOR ACIMA DO MÁXIMO!*
━━━━━━━━━━━━━━━━
⚠️ O valor máximo permitido para recarga é *R$ ${fmt(max)}*.

👉 *Digite agora um valor exato* até *R$ ${fmt(max)}* para continuar.`
    });
  }

  limparEstado(numero);
  return gerarPix(jid, user, valor);
}

async function avisoValorInvalidoPix(jid) {
  return safeSend(jid, {
    text: `⚠️ *Valor inválido!*\n\nDigite apenas números. Exemplo: *15,50*\nOu envie *menu* para cancelar.`
  });
}

async function gerarPix(jid, user, valor) {
  const idCompra = String(Date.now()).slice(-12);
  const expira = new Date(Date.now() + 30 * 60 * 1000);
  const venc = expira.toLocaleString('pt-BR');
  const valorFmt = valor.toFixed(2);
  const pixCode = `00020126580014BR.GOV.BCB.PIX0136${idCompra}520400005303986540${valorFmt}5802BR5913STORE6009SAO PAULO62070503***6304ABCD`;

  estados[user.numero] = {
    tipo: 'PIX_GERADO',
    dados: { idCompra, valor, pixCode, expiraEm: expira.getTime() }
  };

  const caption =
`💰 *ADICIONAR SALDO COM PIX AUTOMÁTICO* 💠

⚠️ Você está prestes a adicionar saldo!

Escaneie o *QR Code* acima ou utilize o *código PIX* enviado abaixo.

O PIX expira em *30 minutos*, pague dentro do prazo.

O saldo será creditado em até *1 minuto* após o pagamento.

⚠️ *ADICIONE APENAS O QUE FOR USAR!*
_Não realizamos reembolsos._

━━━━━━━━❪❃❫━━━━━━━━

🆔 *ID da Compra:* ${idCompra}
💰 *Valor:* R$ ${fmt(valor)}
📅 *Vencimento:* ${venc}

━━━━━━━━❪❃❫━━━━━━━━

🔑 *O código PIX foi enviado abaixo para facilitar o pagamento!*`;

  try {
    const qrBuffer = await QRCode.toBuffer(pixCode);
    await sock.sendMessage(jid, { image: qrBuffer, caption });
  } catch (e) {
    await safeSend(jid, { text: caption });
  }

  await safeSend(jid, { text: `\`${pixCode}\`` });

  await sendButtons(
    jid,
    '👇 *O que deseja fazer agora?*',
    'Pagamento PIX',
    [
      { id: 'btn_pix_copiar', text: '📋 Copiar Código PIX' },
      { id: 'btn_pix_pago', text: '✅ Já Paguei' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ],
    user.numero
  );
}

async function copiarPix(numero, jid, user) {
  const st = estados[numero];
  if (!st || st.tipo !== 'PIX_GERADO') {
    return safeSend(jid, { text: '⚠️ Nenhum PIX pendente encontrado.' });
  }

  await safeSend(jid, {
    text: `📋 *Copie o código abaixo:*\n\n\`${st.dados.pixCode}\`\n\nSegure o código e toque em *Copiar*.`
  });
}

async function confirmarPix(numero, jid, user) {
  const st = estados[numero];
  if (!st || st.tipo !== 'PIX_GERADO') {
    return safeSend(jid, { text: '⚠️ Nenhum PIX pendente encontrado.' });
  }

  if (Date.now() > st.dados.expiraEm) {
    limparEstado(numero);
    return safeSend(jid, { text: '⏳ PIX expirado. Gere um novo PIX.' });
  }

  const { valor, idCompra } = st.dados;
  const anterior = user.saldo;
  user.saldo = arredondar(user.saldo + valor);

  limparEstado(numero);
  await saveData();

  await sendButtons(
    jid,
`✅ *PAGAMENTO CONFIRMADO!*
━━━━━━━━━━━━━━━━
💰 *Valor:* R$ ${fmt(valor)}
💳 *Saldo anterior:* R$ ${fmt(anterior)}
💳 *Saldo atual:* R$ ${fmt(user.saldo)}
🧾 *ID:* ${idCompra}
━━━━━━━━━━━━━━━━
🚀 *Saldo liberado para compras!*`,
    'Escolha uma opção',
    [
      { id: 'btn_servicos', text: '🛍️ Ver Serviços' },
      { id: 'btn_saldo', text: '💸 Novo PIX' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ],
    user.numero
  );
}

// ================= CATÁLOGO =================
async function enviarCatalogo(jid, user) {
  const page = paginasCatalogo[user.numero] || 1;
  const perPage = 6;
  const start = (page - 1) * perPage;
  const slice = db.products.slice(start, start + perPage);

  const rows = slice.map((p) => ({
    title: p.nome,
    description: `💰 R$ ${fmt(p.preco)} | 📦 Estoque: ${p.estoque.length}`,
    rowId: `item_${p.id}`
  }));

  const hasNext = start + perPage < db.products.length;
  if (hasNext) {
    rows.push({
      title: '▶️ PRÓXIMA PÁGINA',
      description: 'Ver mais serviços',
      rowId: 'cat_next'
    });
  }
  if (page > 1) {
    rows.push({
      title: '⬅️ PÁGINA ANTERIOR',
      description: 'Voltar',
      rowId: 'cat_prev'
    });
  }
  rows.push({
    title: '🏠 MENU PRINCIPAL',
    description: 'Voltar ao início',
    rowId: 'item_menu'
  });

  await sendList(
    jid,
    '📁 Ver Serviços',
    'Toque para selecionar um item.',
    '📁 Ver Serviços',
    [
      {
        title: `Página ${page}`,
        rows
      }
    ],
    user.numero
  );
}

async function handleLista(numero, jid, user, listaId) {
  if (!listaId) return enviarCatalogo(jid, user);

  if (listaId === 'item_menu' || listaId === 'cat_menu') {
    return enviarMenu(jid, user);
  }

  if (listaId === 'cat_next') {
    paginasCatalogo[numero] = (paginasCatalogo[numero] || 1) + 1;
    return enviarCatalogo(jid, user);
  }

  if (listaId === 'cat_prev') {
    paginasCatalogo[numero] = Math.max(1, (paginasCatalogo[numero] || 1) - 1);
    return enviarCatalogo(jid, user);
  }

  if (listaId.startsWith('item_')) {
    const prodId = listaId.replace('item_', '');
    const prod = db.products.find((p) => p.id === prodId);
    if (!prod) return enviarCatalogo(jid, user);
    return iniciarCompra(numero, jid, user, prod);
  }

  return enviarCatalogo(jid, user);
}

// ================= COMPRA =================
async function iniciarCompra(numero, jid, user, prod) {
  if (prod.estoque.length <= 0) {
    return sendButtons(
      jid,
      `❌ *Produto esgotado!*\n\nO item *${prod.nome}* está sem estoque no momento.`,
      'Escolha uma opção',
      [
        { id: 'btn_servicos', text: '📁 Ver Serviços' },
        { id: 'btn_menu', text: '🏠 Menu Principal' }
      ],
      user.numero
    );
  }

  if (user.saldo < prod.preco) {
    return sendButtons(
      jid,
      `❌ *Saldo insuficiente!*\n\nVocê tem *R$ ${fmt(user.saldo)}* e precisa de *R$ ${fmt(prod.preco)}*.`,
      'Escolha uma opção',
      [
        { id: 'btn_saldo', text: '💸 Adicionar Saldo' },
        { id: 'btn_servicos', text: '📁 Ver Serviços' },
        { id: 'btn_menu', text: '🏠 Menu Principal' }
      ],
      user.numero
    );
  }

  limparEstado(numero);
  const expira = new Date(Date.now() + db.settings.timeoutCompraMs);

  estados[numero] = {
    tipo: 'CONFIRMANDO_COMPRA',
    dados: { prodId: prod.id, expiraEm: expira.getTime() },
    timer: setTimeout(() => {
      if (estados[numero]?.tipo === 'CONFIRMANDO_COMPRA') {
        limparEstado(numero);
        safeSend(jid, { text: '⏳ Tempo para confirmar expirou. Reserva liberada.' });
      }
    }, db.settings.timeoutCompraMs)
  };

  await sendButtons(
    jid,
`❓ *CONFIRMAR COMPRA*
━━━━━━━━━━━━━━━━━━━━
📦 *Produto:* ${prod.nome}
💰 *Valor:* R$ ${fmt(prod.preco)}
💳 *Seu saldo:* R$ ${fmt(user.saldo)}
📅 *Validade da reserva:* ${expira.toLocaleTimeString('pt-BR')} (5 minutos)
━━━━━━━━━━━━━━━━━━━━
Deseja confirmar a compra?`,
    'Confirme ou cancele',
    [
      { id: `confirmar_compra_${prod.id}`, text: 'Confirmar ✅' },
      { id: `cancelar_compra_${prod.id}`, text: 'Cancelar ❌' }
    ],
    user.numero
  );
}

async function confirmarCompra(numero, jid, user) {
  const st = estados[numero];
  if (!st || st.tipo !== 'CONFIRMANDO_COMPRA') {
    return safeSend(jid, { text: '⚠️ Nenhuma compra pendente.' });
  }

  if (Date.now() > st.dados.expiraEm) {
    limparEstado(numero);
    return safeSend(jid, { text: '⏳ Tempo expirado. Reserva liberada.' });
  }

  const prod = db.products.find((p) => p.id === st.dados.prodId);
  if (!prod || prod.estoque.length === 0) {
    limparEstado(numero);
    return safeSend(jid, { text: '❌ Produto esgotado.' });
  }

  if (user.saldo < prod.preco) {
    limparEstado(numero);
    return safeSend(jid, { text: '❌ Saldo insuficiente.' });
  }

  const cred = prod.estoque.shift();
  user.saldo = arredondar(user.saldo - prod.preco);

  const pedido = {
    id: String(Date.now()).slice(-10),
    produto: prod.nome,
    valor: prod.preco,
    data: new Date().toLocaleDateString('pt-BR'),
    hora: new Date().toLocaleTimeString('pt-BR'),
    numero: user.numero,
    email: cred.email,
    senha: cred.senha,
    link: cred.link
  };

  db.orders.push(pedido);
  limparEstado(numero);
  await saveData();

  await safeSend(jid, {
    text:
`✅ *COMPRA REALIZADA COM SUCESSO!*
━━━━━━━━━━━━━━━━━━━━
📦 *Produto:* ${pedido.produto}
💰 *Valor:* R$ ${fmt(pedido.valor)}
💳 *Saldo atual:* R$ ${fmt(user.saldo)}
📅 *Data/Hora:* ${pedido.data} ${pedido.hora}
━━━━━━━━━━━━━━━━━━━━
📧 *E-mail:* ${pedido.email}
🔑 *Senha:* ${pedido.senha}
🔗 *Link:* ${pedido.link}`
  });

  await sendButtons(
    jid,
    '👇 *Ações da compra:*',
    'Ative ou copie as credenciais',
    [
      { id: `ativar_${pedido.id}`, text: '▶️ Ativar' },
      { id: `copiar_email_${pedido.id}`, text: '📋 Copiar E-mail' },
      { id: `copiar_senha_${pedido.id}`, text: '🔑 Copiar Senha' }
    ],
    user.numero
  );

  await sendButtons(
    jid,
    'O que deseja fazer agora?',
    'Pós-compra',
    [
      { id: 'btn_minhas_compras', text: '🧾 Minhas Compras' },
      { id: 'btn_servicos', text: '🛍️ Ver Serviços' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ],
    user.numero
  );
}

async function cancelarCompra(numero, jid, user) {
  limparEstado(numero);
  await safeSend(jid, { text: '❌ Compra cancelada.' });
  return enviarMenu(jid, user);
}

// ================= AÇÕES PÓS-COMPRA =================
async function acaoAtivar(jid, id) {
  const pedidoId = id.replace('ativar_', '');
  const pedido = db.orders.find((o) => o.id === pedidoId);
  if (!pedido) return safeSend(jid, { text: '⚠️ Pedido não encontrado.' });

  await safeSend(jid, {
    text: `▶️ *Link de ativação:*\n\n${pedido.link}\n\nToque no link acima para abrir.`
  });
}

async function acaoCopiar(jid, id, tipo) {
  const pedidoId = id.replace(`copiar_${tipo}_`, '');
  const pedido = db.orders.find((o) => o.id === pedidoId);
  if (!pedido) return safeSend(jid, { text: '⚠️ Pedido não encontrado.' });

  if (tipo === 'email') {
    await safeSend(jid, {
      text: `📋 *E-mail:*\n\n\`${pedido.email}\`\n\nSegure para copiar.`
    });
  } else {
    await safeSend(jid, {
      text: `🔑 *Senha:*\n\n\`${pedido.senha}\`\n\nSegure para copiar.`
    });
  }
}

// ================= MINHA CONTA =================
async function enviarConta(jid, user) {
  await sendButtons(
    jid,
`📋 *SUA CONTA*
━━━━━━━━━━━━━━━━━━━━
👤 *Nome:* ${user.nome}
🆔 *Número:* ${user.numero}
📱 *WhatsApp:* wa.me/${user.numero}
📣 *Indicador:* ${user.indicador}
🏷️ *Cargo:* ${user.cargo}
💰 *Saldo:* R$ ${fmt(user.saldo)}
🎁 *Bônus:* R$ ${fmt(user.bonus)}
━━━━━━━━━━━━━━━━━━━━`,
    'Escolha uma opção',
    [
      { id: 'btn_minhas_compras', text: '🛍️ Minhas Compras' },
      { id: 'btn_resgatar', text: '💰 Resgatar Saldo' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ],
    user.numero
  );
}

// ================= RESGATAR BÔNUS =================
async function iniciarResgate(jid, user) {
  if (user.bonus <= 0) {
    return sendButtons(
      jid,
      `🎁 *Você possui R$ 0,00 em bônus.*\n\nNo momento não há bônus disponível para conversão em saldo.`,
      'Escolha uma opção',
      [
        { id: 'btn_saldo', text: '💸 Adicionar Saldo' },
        { id: 'btn_servicos', text: '📁 Ver Serviços' },
        { id: 'btn_menu', text: '🏠 Menu Principal' }
      ],
      user.numero
    );
  }

  limparEstado(user.numero);

  estados[user.numero] = {
    tipo: 'AGUARDANDO_CONVERSAO_BONUS',
    timer: setTimeout(() => {
      if (estados[user.numero]?.tipo === 'AGUARDANDO_CONVERSAO_BONUS') {
        limparEstado(user.numero);
        safeSend(`${user.numero}@s.whatsapp.net`, { text: '⏳ Tempo esgotado! Conversão cancelada.' });
      }
    }, db.settings.timeoutBonusMs)
  };

  await safeSend(jid, {
    text:
`⏳ *Você possui R$ ${fmt(user.bonus)} em bônus.*

Informe a quantidade que deseja converter em saldo.
Você tem *80 segundos* para responder.`
  });
}

async function avisoConversaoInvalida(jid) {
  return safeSend(jid, {
    text: `⚠️ *Valor inválido!* Digite apenas números. Exemplo: *1* ou *1,50*.`
  });
}

async function processarConversaoBonus(numero, jid, user, texto) {
  const valor = parseFloat(String(texto).replace(',', '.'));

  if (!Number.isFinite(valor) || isNaN(valor) || valor <= 0) {
    return avisoConversaoInvalida(jid);
  }

  if (valor < 1) {
    return safeSend(jid, {
      text: `⚠️ *Valor menor que o permitido!*\nDigite o valor exato a partir de *R$ 1,00*.`
    });
  }

  if (valor > user.bonus) {
    return safeSend(jid, {
      text: `⚠️ *Valor maior que o seu bônus!*\nVocê possui apenas *R$ ${fmt(user.bonus)}*. Digite um valor exato até *R$ ${fmt(user.bonus)}*.`
    });
  }

  if (estados[numero]?.timer) clearTimeout(estados[numero].timer);

  estados[numero] = {
    tipo: 'CONFIRMANDO_CONVERSAO',
    dados: { valor }
  };

  await sendButtons(
    jid,
`❓ *CONFIRMAR CONVERSÃO*
━━━━━━━━━━━━━━━━━━━━
Deseja converter *R$ ${fmt(valor)}* em saldo?`,
    'Confirme ou cancele',
    [
      { id: 'conf_conv_sim', text: 'Confirmar ✅' },
      { id: 'conf_conv_nao', text: 'Cancelar ❌' }
    ],
    user.numero
  );
}

async function confirmarConversao(numero, jid, user) {
  const st = estados[numero];
  if (!st || st.tipo !== 'CONFIRMANDO_CONVERSAO') {
    return safeSend(jid, { text: '⚠️ Nenhuma conversão pendente.' });
  }

  const { valor } = st.dados;
  const saldoAnterior = user.saldo;

  user.saldo = arredondar(user.saldo + valor);
  user.bonus = arredondar(Math.max(0, user.bonus - valor));

  limparEstado(numero);
  await saveData();

  await sendButtons(
    jid,
`✅ *Saldo convertido com sucesso!*
━━━━━━━━━━━━━━━━━━━━
💵 *Saldo anterior:* R$ ${fmt(saldoAnterior)}
💰 *Saldo atual:* R$ ${fmt(user.saldo)}
🎁 *Bônus restante:* R$ ${fmt(user.bonus)}`,
    'Escolha uma opção',
    [
      { id: 'btn_servicos', text: '🛍️ Assinaturas Premium' },
      { id: 'btn_conta', text: '👤 Minha Conta' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ],
    user.numero
  );
}

async function cancelarConversao(numero, jid, user) {
  limparEstado(numero);
  await safeSend(jid, { text: '❌ Conversão cancelada.' });
  return enviarMenu(jid, user);
}

// ================= MINHAS COMPRAS (PDF) =================
async function enviarMinhasCompras(jid, user) {
  const compras = db.orders.filter((o) => o.numero === user.numero);

  if (compras.length === 0) {
    return sendButtons(
      jid,
      '🧾 *Você ainda não realizou nenhuma compra.*',
      'Escolha uma opção',
      [
        { id: 'btn_servicos', text: '🛍️ Ver Serviços' },
        { id: 'btn_menu', text: '🏠 Menu Principal' }
      ],
      user.numero
    );
  }

  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  const chunks = [];

  doc.on('data', (c) => chunks.push(c));

  doc.on('end', async () => {
    const buffer = Buffer.concat(chunks);

    await sock.sendMessage(jid, {
      document: buffer,
      mimetype: 'application/pdf',
      fileName: `Recibo_${user.numero}.pdf`,
      caption: '📄 *Seu recibo de compras*'
    });

    await sendButtons(
      jid,
      'O que deseja fazer agora?',
      'Pós-recibo',
      [
        { id: 'btn_servicos', text: '🛍️ Ver Serviços' },
        { id: 'btn_menu', text: '🏠 Menu Principal' }
      ],
      user.numero
    );
  });

  doc.fontSize(18).text('RECIBO DE COMPRAS', { align: 'center' });
  doc.moveDown();
  doc.fontSize(11).text(`Cliente: ${user.numero}`);
  doc.moveDown();

  for (const c of compras) {
    doc.fontSize(12).text(`Pedido: #${c.id}`, { underline: true });
    doc.fontSize(10);
    doc.text(`Data da compra: ${c.data}`);
    doc.text(`Hora solicitada: ${c.hora}`);
    doc.text(`Numero: ${c.numero}`);
    doc.text(`Produto: ${c.produto}`);
    doc.text(`Valor: R$ ${fmt(c.valor)}`);
    doc.text(`E-mail: ${c.email}`);
    doc.text(`Senha: ${c.senha}`);
    doc.text(`Link: ${c.link}`);
    doc.moveDown();
    doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
    doc.moveDown();
  }

  doc.end();
}

// ================= OUTRAS TELAS =================
async function enviarAssociado(jid, user) {
  await sendButtons(
    jid,
`💼 *ÁREA DO ASSOCIADO*
━━━━━━━━━━━━━━━━━━━━
Área exclusiva para revendedores.
Fale com o suporte para liberar seu acesso.`,
    'Escolha uma opção',
    [
      { id: 'btn_suporte', text: '🆘 Suporte' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ],
    user?.numero
  );
}

async function enviarSuporte(jid, user) {
  await sendButtons(
    jid,
`👤 *SUPORTE OFICIAL*
━━━━━━━━━━━━━━━━━━━━
⚠️ Para dúvidas, pagamentos, acessos, materiais, renovações ou qualquer outro assunto, fale apenas pelo canal oficial.`,
    'Escolha uma opção',
    [
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ],
    user?.numero
  );
}

async function enviarCriador(jid, user) {
  await sendButtons(
    jid,
`👨‍💻 *CRIADOR*
━━━━━━━━━━━━━━━━━━━━
Fale com o criador pelo suporte oficial.`,
    'Escolha uma opção',
    [
      { id: 'btn_suporte', text: '🆘 Suporte' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ],
    user?.numero
  );
}

// ================= TELEGRAM ADMIN =================
function isAdmin(chatId) {
  return !ADMIN_ID || String(chatId) === ADMIN_ID;
}

async function iniciarPareamento(numeroRaw, chatId) {
  const numero = normalizeNumber(numeroRaw);

  if (conectado) {
    return tg.sendMessage(chatId, '✅ WhatsApp já conectado.');
  }

  if (pareando) {
    return tg.sendMessage(chatId, '⏳ Já existe um pareamento em andamento.');
  }

  manualClose = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(new Error('Novo pareamento'));
    } catch {}
    sock = null;
  }

  await clearAuth();

  conectado = false;
  iniciando = false;
  manualClose = false;

  tg.sendMessage(chatId, `📱 Gerando código para *${numero}*...`, { parse_mode: 'Markdown' });
  await conectarWhats({ numero, chatId, pedirCodigo: true });
}

tg.onText(/^\/start(?:\s+(\d+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return tg.sendMessage(chatId, '⛔ Acesso negado.');

  const numero = match[1];
  if (numero) return iniciarPareamento(numero, chatId);

  tg.sendMessage(
    chatId,
`👋 *Pareamento WhatsApp*

1) Envie: /pair 5544999564227 (seu número com DDI+DDD)
2) Ou: /start 5544999564227

Comandos admin:
/status — ver conexão
/desconectar — sair da sessão
/saldo NUMERO VALOR — adicionar saldo
/bonus NUMERO VALOR — adicionar bônus
/broadcast TEXTO — enviar a todos
/revoke — apagar sessão

⚠️ Recomendado configurar MONGODB_URI para a sessão não sumir quando o Render reiniciar.`,
    { parse_mode: 'Markdown' }
  );
});

tg.onText(/^\/(pair|parear)\s*(\d+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return tg.sendMessage(chatId, '⛔ Acesso negado.');
  return iniciarPareamento(match[2], chatId);
});

tg.onText(/^\/status/, (msg) => {
  if (!isAdmin(msg.chat.id)) return;
  tg.sendMessage(msg.chat.id, conectado ? '✅ WhatsApp conectado.' : '❌ Desconectado.');
});

tg.onText(/^\/desconectar/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  manualClose = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    if (sock) {
      sock.ev.removeAllListeners();
      await sock.logout();
    }
  } catch {}

  sock = null;
  conectado = false;
  pareando = false;
  iniciando = false;

  tg.sendMessage(chatId, '✅ Desconectado.');
});

tg.onText(/^\/revoke/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  manualClose = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    if (sock) {
      sock.ev.removeAllListeners();
      await sock.logout();
    }
  } catch {}

  sock = null;
  await clearAuth();

  conectado = false;
  pareando = false;
  iniciando = false;

  tg.sendMessage(chatId, '✅ Sessão apagada. Envie /pair SEUNUMERO para gerar novo código.');
});

tg.onText(/^\/saldo\s+(\d+)\s+([\d.,]+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  const num = normalizeNumber(match[1]);
  const val = parseFloat(match[2].replace(',', '.'));

  if (isNaN(val)) return tg.sendMessage(chatId, 'Valor inválido.');

  const u = getUser(num);
  u.saldo = arredondar(u.saldo + val);
  await saveData();

  tg.sendMessage(chatId, `✅ Saldo de ${num} agora é R$ ${fmt(u.saldo)}`);
});

tg.onText(/^\/bonus\s+(\d+)\s+([\d.,]+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  const num = normalizeNumber(match[1]);
  const val = parseFloat(match[2].replace(',', '.'));

  if (isNaN(val)) return tg.sendMessage(chatId, 'Valor inválido.');

  const u = getUser(num);
  u.bonus = arredondar(u.bonus + val);
  await saveData();

  tg.sendMessage(chatId, `✅ Bônus de ${num} agora é R$ ${fmt(u.bonus)}`);
});

tg.onText(/^\/broadcast\s+(.+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  if (!sock || !conectado) {
    return tg.sendMessage(chatId, '❌ WhatsApp não conectado.');
  }

  const texto = match[1];
  let enviados = 0;

  for (const num of Object.keys(db.users)) {
    try {
      await sock.sendMessage(`${num}@s.whatsapp.net`, { text: texto });
      enviados++;
    } catch {}
  }

  tg.sendMessage(chatId, `✅ Enviado para ${enviados} usuário(s).`);
});

// ================= STARTUP =================
(async () => {
  await loadData();
  console.log('✅ Bot iniciado.');

  try {
    const { state } = await getAuthState();

    if (state.creds?.registered) {
      console.log('🔄 Sessão registrada encontrada. Reconectando...');
      conectarWhats({ pedirCodigo: false });
    } else {
      console.log('ℹ️ Sem sessão registrada. Envie /pair NUMERO no Telegram.');
    }
  } catch (e) {
    console.log('Sem sessão salva para reconectar:', e.message);
  }
})();

tg.on('polling_error', (err) => {
  console.error('polling_error:', err.message);
});
