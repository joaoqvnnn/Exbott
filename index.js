const express = require('express');
const TelegramBot = require('node-telegram-bot-api');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  generateWAMessageFromContent,
  Browsers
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

if (!TG_TOKEN || TG_TOKEN === 'undefined') {
  console.error('❌ TELEGRAM_TOKEN não configurado.');
  process.exit(1);
}

// ================= SERVIDOR =================
const app = express();
app.get('/', (_, res) => res.send('Bot Online'));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Rodando na porta ' + PORT));

const tg = new TelegramBot(TG_TOKEN, { polling: true });

// ================= ESTADO GLOBAL =================
let sock = null;
let conectado = false;
let pareando = false;
let conectando = false;

const DB_FILE = './data.json';
let db = {
  users: {},
  products: [
    {
      id: 'steam',
      nome: 'STEAM (JOGOS ALEATÓRIOS)',
      preco: 4.0,
      estoque: [
        { email: 'steam1@teste.com', senha: 'senha123', link: 'https://store.steampowered.com' },
        { email: 'steam2@teste.com', senha: 'senha456', link: 'https://store.steampowered.com' }
      ]
    },
    {
      id: 'tidal_familia',
      nome: 'TIDAL MUSIC (FAMÍLIA)',
      preco: 4.0,
      estoque: [
        { email: 'tidal1@teste.com', senha: 'tidal123', link: 'https://tidal.com' }
      ]
    },
    {
      id: 'viki',
      nome: 'VIKI RAKUTEN (PLUS)',
      preco: 4.0,
      estoque: [
        { email: 'viki1@teste.com', senha: 'viki123', link: 'https://viki.com' }
      ]
    },
    {
      id: 'youtube',
      nome: 'YOUTUBE PREMIUM (LINK DE CONVITE)',
      preco: 8.0,
      estoque: [
        { email: 'yt1@teste.com', senha: 'yt12345', link: 'https://youtube.com/premium' }
      ]
    }
  ],
  orders: [],
  settings: {
    minPix: 5.0,
    maxPix: 500.0,
    bonusInicial: 1.0,
    timeoutBonusMs: 80000,
    suporteLink: 'https://t.me/contato_suporte'
  }
};

const estados = {};
const menuCache = {};

// ================= PERSISTÊNCIA =================
function loadLocal() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const lido = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db = { ...db, ...lido };
    }
  } catch (e) {
    console.log('Erro loadLocal:', e.message);
  }
}

async function loadMongo() {
  if (!MONGODB_URI) return;
  try {
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    const doc = await client.db('zapbot').collection('bot_data').findOne({ _id: 'main' });
    if (doc) {
      delete doc._id;
      db = { ...db, ...doc };
    }
    await client.close();
  } catch (e) {
    console.log('Erro loadMongo:', e.message);
  }
}

async function saveData() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch (e) {}
  if (!MONGODB_URI) return;
  try {
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    await client.db('zapbot').collection('bot_data').updateOne(
      { _id: 'main' },
      { $set: { ...db } },
      { upsert: true }
    );
    await client.close();
  } catch (e) {
    console.log('Erro saveMongo:', e.message);
  }
}

async function restoreAuthFromMongo() {
  if (!MONGODB_URI) return;
  try {
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    const docs = await client.db('zapbot').collection('wa_auth').find({}).toArray();
    if (!fs.existsSync('./auth')) fs.mkdirSync('./auth', { recursive: true });
    for (const d of docs) {
      fs.writeFileSync(path.join('./auth', d._id), Buffer.from(d.data, 'base64'));
    }
    await client.close();
  } catch (e) {
    console.log('Erro restoreAuth:', e.message);
  }
}

async function syncAuthToMongo() {
  if (!MONGODB_URI || !fs.existsSync('./auth')) return;
  try {
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    const col = client.db('zapbot').collection('wa_auth');
    for (const f of fs.readdirSync('./auth')) {
      const data = fs.readFileSync(path.join('./auth', f));
      await col.updateOne(
        { _id: f },
        { $set: { data: data.toString('base64') } },
        { upsert: true }
      );
    }
    await client.close();
  } catch (e) {
    console.log('Erro syncAuth:', e.message);
  }
}

// ================= UTIL =================
function getUser(num) {
  if (!db.users[num]) {
    db.users[num] = {
      numero: num,
      nome: 'Usuário',
      saldo: 0,
      bonus: db.settings.bonusInicial,
      cargo: 'USUARIO',
      indicador: 'direto',
      criadoEm: Date.now()
    };
  }
  return db.users[num];
}

function fmt(v) {
  return Number(v || 0).toFixed(2).replace('.', ',');
}

function limparEstado(num) {
  if (estados[num]?.timer) clearTimeout(estados[num].timer);
  delete estados[num];
}

function parseParamsId(paramsJson) {
  if (!paramsJson) return null;
  try {
    return JSON.parse(paramsJson).id;
  } catch {
    return paramsJson;
  }
}

// ================= TELEGRAM =================
function isAdmin(chatId) {
  return !ADMIN_ID || String(chatId) === ADMIN_ID;
}

tg.onText(/^\/start(?:\s+(\d+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return tg.sendMessage(chatId, '⛔ Acesso negado.');
  const numero = match[1];
  if (numero) return iniciarWhats(numero.replace(/\D/g, ''), chatId, true);
  tg.sendMessage(
    chatId,
`👋 *Pareamento WhatsApp*

1) Envie: /pair 554499999999 (seu número com DDI+DDD)
2) Ou: /start 554499999999

Comandos admin:
/status — ver conexão
/desconectar — sair da sessão
/saldo NUMERO VALOR — add saldo
/bonus NUMERO VALOR — add bônus
/broadcast TEXTO — enviar a todos
/revoke — apagar sessão local/mongo`,
    { parse_mode: 'Markdown' }
  );
});

tg.onText(/^\/(pair|parear)\s*(\d+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return tg.sendMessage(chatId, '⛔ Acesso negado.');
  const numero = match[2].replace(/\D/g, '');
  if (conectado) return tg.sendMessage(chatId, '✅ WhatsApp já conectado.');
  if (pareando) return tg.sendMessage(chatId, '⏳ Já existe um pareamento em andamento.');
  await iniciarWhats(numero, chatId, true);
});

tg.onText(/^\/status/, (msg) => {
  if (!isAdmin(msg.chat.id)) return;
  tg.sendMessage(msg.chat.id, conectado ? '✅ WhatsApp conectado.' : '❌ Desconectado.');
});

tg.onText(/^\/desconectar/, async (msg) => {
  if (!isAdmin(msg.chat.id)) return;
  try {
    if (sock) {
      sock.ev.removeAllListeners();
      await sock.logout();
    }
  } catch (e) {}
  conectado = false;
  pareando = false;
  conectando = false;
  tg.sendMessage(msg.chat.id, '✅ Desconectado.');
});

tg.onText(/^\/saldo\s+(\d+)\s+([\d.,]+)/, async (msg, match) => {
  if (!isAdmin(msg.chat.id)) return;
  const num = match[1];
  const val = parseFloat(match[2].replace(',', '.'));
  if (isNaN(val)) return tg.sendMessage(msg.chat.id, 'Valor inválido.');
  const u = getUser(num);
  u.saldo += val;
  await saveData();
  tg.sendMessage(msg.chat.id, `✅ Saldo de ${num} agora é R$ ${fmt(u.saldo)}`);
});

tg.onText(/^\/bonus\s+(\d+)\s+([\d.,]+)/, async (msg, match) => {
  if (!isAdmin(msg.chat.id)) return;
  const num = match[1];
  const val = parseFloat(match[2].replace(',', '.'));
  if (isNaN(val)) return tg.sendMessage(msg.chat.id, 'Valor inválido.');
  const u = getUser(num);
  u.bonus += val;
  await saveData();
  tg.sendMessage(msg.chat.id, `✅ Bônus de ${num} agora é R$ ${fmt(u.bonus)}`);
});

tg.onText(/^\/broadcast\s+(.+)/, async (msg, match) => {
  if (!isAdmin(msg.chat.id)) return;
  if (!sock || !conectado) return tg.sendMessage(msg.chat.id, '❌ WhatsApp não conectado.');
  const texto = match[1];
  let enviados = 0;
  for (const num of Object.keys(db.users)) {
    try {
      await sock.sendMessage(`${num}@s.whatsapp.net`, { text: texto });
      enviados++;
    } catch (e) {}
  }
  tg.sendMessage(msg.chat.id, `✅ Enviado para ${enviados} usuário(s).`);
});

tg.onText(/^\/revoke/, async (msg) => {
  if (!isAdmin(msg.chat.id)) return;
  try {
    if (fs.existsSync('./auth')) fs.rmSync('./auth', { recursive: true, force: true });
  } catch (e) {}
  if (MONGODB_URI) {
    try {
      const client = new MongoClient(MONGODB_URI);
      await client.connect();
      await client.db('zapbot').collection('wa_auth').deleteMany({});
      await client.close();
    } catch (e) {}
  }
  conectado = false;
  pareando = false;
  conectando = false;
  tg.sendMessage(msg.chat.id, '✅ Sessão apagada. Rode /pair NUMERO para gerar novo código.');
});

// ================= BAILEYS =================
async function iniciarWhats(numero, chatId, pedirCodigo = true) {
  if (conectando) return;
  conectando = true;

  try {
    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end(undefined);
      } catch (e) {}
      sock = null;
    }

    await restoreAuthFromMongo();
    const { state, saveCreds } = await useMultiFileAuthState('./auth');
    const { version } = await fetchLatestBaileysVersion();

    const currentSock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: true,
      syncFullHistory: false
    });

    sock = currentSock;
    conectando = false;

    currentSock.ev.on('creds.update', async () => {
      await saveCreds();
      await syncAuthToMongo();
    });

    if (!currentSock.authState.creds.registered && pedirCodigo && numero) {
      pareando = true;
      setTimeout(async () => {
        try {
          if (sock !== currentSock) return;
          if (currentSock.authState.creds.registered) return;
          const codigo = await currentSock.requestPairingCode(numero);
          pareando = false;
          if (chatId) {
            tg.sendMessage(
              chatId,
`🔑 *Código de pareamento:* \`${codigo}\`

📱 Abra o WhatsApp → Configurações → Dispositivos Conectados → Conectar com número de telefone → digite o código acima.

⚠️ O código expira rápido. Se der erro, rode /pair novamente.`,
              { parse_mode: 'Markdown' }
            );
          }
        } catch (e) {
          pareando = false;
          if (chatId) tg.sendMessage(chatId, '❌ Erro ao gerar código: ' + e.message);
        }
      }, 3500);
    } else {
      pareando = false;
    }

    currentSock.ev.on('connection.update', async (u) => {
      const { connection, lastDisconnect } = u;

      if (connection === 'open') {
        conectado = true;
        pareando = false;
        conectando = false;
        await syncAuthToMongo();
        if (chatId) {
          tg.sendMessage(chatId, '✅ WhatsApp conectado com sucesso!');
        } else if (ADMIN_ID) {
          tg.sendMessage(ADMIN_ID, '✅ WhatsApp reconectado com sucesso!');
        }
      }

      if (connection === 'close') {
        conectado = false;
        const code = lastDisconnect?.error?.output?.statusCode;

        // 🔄 515 = restartRequired após pareamento — reconecta na hora!
        if (code === DisconnectReason.restartRequired || code === 515) {
          if (chatId) tg.sendMessage(chatId, '🔄 Pareamento aceito! Reconectando...');
          setTimeout(() => {
            iniciarWhats(numero, chatId, false);
          }, 1500);
          return;
        }

        if (code === DisconnectReason.loggedOut || code === 401) {
          pareando = false;
          conectando = false;
          if (chatId) tg.sendMessage(chatId, '❌ Sessão encerrada. Envie /pair NUMERO.');
          return;
        }

        // Se já está registrado, tenta reconectar automaticamente em quedas normais
        if (currentSock.authState.creds.registered) {
          pareando = false;
          setTimeout(() => {
            iniciarWhats(numero, chatId, false);
          }, 3000);
        } else {
          pareando = false;
          conectando = false;
          if (chatId) {
            tg.sendMessage(chatId, `⚠️ Conexão fechada (${code || 'sem código'}). Envie /pair NUMERO para reconectar.`);
          }
        }
      }
    });

    currentSock.ev.on('messages.upsert', async ({ messages }) => {
      const m = messages[0];
      if (!m?.message || m.key.fromMe) return;
      const jid = m.key.remoteJid;
      if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') return;

      const numeroMsg = jid.split('@')[0];
      const user = getUser(numeroMsg);

      const texto =
        m.message.conversation ||
        m.message.extendedTextMessage?.text ||
        '';

      const botaoId =
        m.message.buttonsResponseMessage?.selectedButtonId ||
        m.message.templateButtonReplyMessage?.selectedId ||
        parseParamsId(m.message.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson);

      const listaId =
        m.message.listResponseMessage?.singleSelectReply?.selectedRowId;

      await router(numeroMsg, jid, user, texto.trim(), botaoId, listaId);
    });
  } catch (e) {
    conectando = false;
    pareando = false;
    if (chatId) tg.sendMessage(chatId, '❌ Erro Baileys: ' + e.message);
  }
}

// ================= ENVIO =================
async function sendButtons(jid, text, footer, buttons, numero = null) {
  if (numero && buttons?.length) {
    menuCache[numero] = buttons;
  }
  try {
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
  } catch (e) {
    const linhas = buttons.map((b, i) => `${i + 1}️⃣ ${b.text}`).join('\n');
    await sock.sendMessage(jid, {
      text: `${text}\n\n${footer || ''}\n\n${linhas}\n\nResponda com o número da opção.`
    });
  }
}

async function sendList(jid, title, description, buttonText, sections) {
  try {
    const msg = generateWAMessageFromContent(
      jid,
      {
        listMessage: {
          title,
          description,
          buttonText,
          footerText: description,
          listType: 1,
          sections
        }
      },
      { userJid: sock.user?.id }
    );
    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
  } catch (e) {
    await sock.sendMessage(jid, { text: `${title}\n\n${description}` });
  }
}

// ================= ROUTER =================
async function router(numero, jid, user, texto, botaoId, listaId) {
  const st = estados[numero];

  // ===== AGUARDANDO VALOR PIX =====
  if (st?.tipo === 'AGUARDANDO_VALOR_PIX') {
    if (/^(menu|cancelar|sair)$/i.test(texto)) {
      limparEstado(numero);
      await sock.sendMessage(jid, { text: '❌ Operação cancelada.' });
      return enviarMenu(jid, user);
    }
    if (botaoId || listaId) return avisoValorInvalidoPix(jid);
    return processarValorPix(numero, jid, user, texto);
  }

  // ===== AGUARDANDO CONVERSÃO BÔNUS =====
  if (st?.tipo === 'AGUARDANDO_CONVERSAO_BONUS') {
    if (/^(menu|cancelar|sair)$/i.test(texto)) {
      limparEstado(numero);
      await sock.sendMessage(jid, { text: '❌ Conversão cancelada.' });
      return enviarMenu(jid, user);
    }
    if (botaoId || listaId) return avisoConversaoInvalida(jid);
    return processarConversaoBonus(numero, jid, user, texto);
  }

  // ===== CONFIRMANDO COMPRA =====
  if (st?.tipo === 'CONFIRMANDO_COMPRA') {
    if (botaoId) return handleBotao(numero, jid, user, botaoId);
    if (/^(1|sim|confirmar|s)$/i.test(texto)) return confirmarCompra(numero, jid, user, null);
    if (/^(2|nao|não|cancelar|n)$/i.test(texto)) return cancelarCompra(numero, jid, user);
  }

  // ===== CONFIRMANDO CONVERSÃO =====
  if (st?.tipo === 'CONFIRMANDO_CONVERSAO') {
    if (botaoId) return handleBotao(numero, jid, user, botaoId);
    if (/^(1|sim|confirmar|s)$/i.test(texto)) return confirmarConversao(numero, jid, user);
    if (/^(2|nao|não|cancelar|n)$/i.test(texto)) return cancelarConversao(numero, jid, user);
  }

  // Comandos de texto
  const cmd = texto.toLowerCase();
  if (['oi', 'olá', 'ola', 'menu', 'inicio', 'início', 'start'].includes(cmd)) {
    return enviarMenu(jid, user);
  }

  // Cliques em botões
  if (botaoId) return handleBotao(numero, jid, user, botaoId);

  // Itens de lista
  if (listaId) return handleLista(numero, jid, user, listaId);

  // Fallback por número (se botões não renderizaram)
  if (/^\d+$/.test(texto) && menuCache[numero]) {
    const idx = parseInt(texto, 10) - 1;
    const btn = menuCache[numero][idx];
    if (btn) return handleBotao(numero, jid, user, btn.id);
  }

  // Fallback geral
  return enviarMenu(jid, user);
}

// ================= MENU PRINCIPAL =================
async function enviarMenu(jid, user) {
  await sendButtons(
    jid,
`🫡 *BEM-VINDO(A)!*

🚀 *STREAMINGS COM PREÇO DE REVENDA!*

Acesse contas de diversos serviços com preços especiais para uso próprio ou revenda. 💰

⚠️ *Reembolso somente em saldo.*

━━━━━━━━━━━━━━━━━━━━
👤 *NÚMERO:* ${user.numero}
💰 *SALDO:* R$ ${fmt(user.saldo)}
🎁 *BÔNUS:* R$ ${fmt(user.bonus)}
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

// ================= HANDLERS DE BOTÃO =================
async function handleBotao(numero, jid, user, id) {
  if (id === 'btn_saldo') return enviarMenuPix(jid, user);
  if (id === 'btn_servicos') return enviarCatalogo(jid);
  if (id === 'btn_conta') return enviarConta(jid, user);
  if (id === 'btn_associado') return enviarAssociado(jid, user);
  if (id === 'btn_suporte') return enviarSuporte(jid, user);
  if (id === 'btn_criador') return enviarCriador(jid, user);
  if (id === 'btn_menu') return enviarMenu(jid, user);

  if (id === 'btn_minhas_compras') return enviarMinhasCompras(jid, user);
  if (id === 'btn_resgatar') return iniciarResgate(jid, user);

  if (id.startsWith('pix_')) return escolherPix(numero, jid, user, id);
  if (id === 'btn_pix_copiar') return copiarPix(jid);
  if (id === 'btn_pix_pago') return confirmarPix(numero, jid, user);

  if (id.startsWith('confirmar_compra_')) return confirmarCompra(numero, jid, user, id);
  if (id.startsWith('cancelar_compra_')) return cancelarCompra(numero, jid, user);

  if (id === 'conf_conv_sim') return confirmarConversao(numero, jid, user);
  if (id === 'conf_conv_nao') return cancelarConversao(numero, jid, user);

  if (id.startsWith('ativar_')) return acaoAtivar(jid, id);
  if (id.startsWith('copiar_email_')) return acaoCopiar(jid, id, 'email');
  if (id.startsWith('copiar_senha_')) return acaoCopiar(jid, id, 'senha');

  return enviarMenu(jid, user);
}

// ================= PIX =================
async function enviarMenuPix(jid, user) {
  await sendButtons(
    jid,
`╭━━━〔 💸 *RECARGA VIA PIX* 〕━━━╮
┃
┃ 💰 Escolha um valor ou defina
┃ ✏️ um valor personalizado.
┃
┃ ⚡ *Crédito automático e imediato*
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━╯

👇 *Toque em uma opção abaixo:*`,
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
    return sock.sendMessage(jid, {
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
  return gerarPix(jid, user, valor);
}

async function processarValorPix(numero, jid, user, texto) {
  const valor = parseFloat(String(texto).replace(',', '.'));
  const min = db.settings.minPix;
  const max = db.settings.maxPix;

  if (isNaN(valor) || valor <= 0) {
    return sock.sendMessage(jid, {
      text: `⚠️ *Valor inválido!*\n\nDigite apenas números. Exemplo: *15,50*`
    });
  }

  if (valor < min) {
    return sock.sendMessage(jid, {
      text:
`❌ *VALOR ABAIXO DO MÍNIMO!*
━━━━━━━━━━━━━━━━
⚠️ O valor mínimo para recarga é *R$ ${fmt(min)}*.

👉 *Digite agora o valor exato* a partir de *R$ ${fmt(min)}* para continuar.`
    });
  }

  if (valor > max) {
    return sock.sendMessage(jid, {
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
  return sock.sendMessage(jid, {
    text: `⚠️ *Valor inválido!*\n\nDigite apenas números. Exemplo: *15,50*\nOu envie *menu* para cancelar.`
  });
}

async function gerarPix(jid, user, valor) {
  const idCompra = String(Date.now()).slice(-12);
  const expira = new Date(Date.now() + 30 * 60 * 1000);
  const venc = expira.toLocaleString('pt-BR');
  const pixCode = `00020126580014BR.GOV.BCB.PIX0136${idCompra}520400005303986540${valor.toFixed(2)}5802BR5913STORE6009SAO PAULO62070503***6304ABCD`;

  estados[user.numero] = {
    tipo: 'PIX_GERADO',
    dados: { idCompra, valor, pixCode, expiraEm: expira.getTime() }
  };

  try {
    const qrBuffer = await QRCode.toBuffer(pixCode);
    await sock.sendMessage(jid, {
      image: qrBuffer,
      caption:
`╭━━━〔 💰 *RECARGA AUTOMÁTICA* 〕━━━╮
┃
┃ 💠 *Pagamento via PIX*
┃
┃ 📲 Escaneie o *QR Code* acima ou
┃ utilize o *código PIX* enviado abaixo.
┃
┃ ⏱️ *Validade:* 30 minutos
┃ ⚡ *Crédito:* em até 1 minuto após o pagamento
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯

⚠️ *Adicione apenas o valor que for utilizar.*
_Não realizamos reembolsos._

━━━━━━━━❪❃❫━━━━━━━━

🆔 *ID da Compra:* ${idCompra}
💰 *Valor:* R$ ${fmt(valor)}
📅 *Vencimento:* ${venc}

━━━━━━━━❪❃❫━━━━━━━━

🔑 *O código PIX foi enviado abaixo para facilitar o pagamento!*

\`${pixCode}\``
    });
  } catch (e) {
    await sock.sendMessage(jid, { text: '❌ Erro ao gerar QR Code.' });
  }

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

async function copiarPix(jid) {
  return sock.sendMessage(jid, {
    text: '📋 *Código PIX enviado acima.*\n\nSegure o código na mensagem anterior e toque em *Copiar*.'
  });
}

async function confirmarPix(numero, jid, user) {
  const st = estados[numero];
  if (!st || st.tipo !== 'PIX_GERADO') {
    return sock.sendMessage(jid, { text: '⚠️ Nenhum PIX pendente encontrado.' });
  }
  const { valor, idCompra } = st.dados;
  const anterior = user.saldo;
  user.saldo += valor;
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
async function enviarCatalogo(jid) {
  const rows = db.products.slice(0, 10).map((p) => ({
    title: p.nome,
    description: `💰 R$ ${fmt(p.preco)} | 📦 Estoque: ${p.estoque.length}`,
    rowId: `item_${p.id}`
  }));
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
    [{ title: 'Assinaturas Disponíveis', rows }]
  );
}

async function handleLista(numero, jid, user, listaId) {
  if (listaId === 'item_menu') return enviarMenu(jid, user);
  if (listaId.startsWith('item_')) {
    const prodId = listaId.replace('item_', '');
    const prod = db.products.find((p) => p.id === prodId);
    if (!prod) return enviarCatalogo(jid);
    return iniciarCompra(numero, jid, user, prod);
  }
  return enviarCatalogo(jid);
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

  const expira = new Date(Date.now() + 5 * 60 * 1000);
  estados[numero] = {
    tipo: 'CONFIRMANDO_COMPRA',
    dados: { prodId: prod.id, expiraEm: expira.getTime() }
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
    return sock.sendMessage(jid, { text: '⚠️ Nenhuma compra pendente.' });
  }
  if (Date.now() > st.dados.expiraEm) {
    limparEstado(numero);
    return sock.sendMessage(jid, { text: '⏳ Tempo expirado. Reserva liberada.' });
  }

  const prod = db.products.find((p) => p.id === st.dados.prodId);
  if (!prod || prod.estoque.length === 0) {
    limparEstado(numero);
    return sock.sendMessage(jid, { text: '❌ Produto esgotado.' });
  }
  if (user.saldo < prod.preco) {
    limparEstado(numero);
    return sock.sendMessage(jid, { text: '❌ Saldo insuficiente.' });
  }

  const cred = prod.estoque.shift();
  user.saldo -= prod.preco;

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

  await sock.sendMessage(jid, {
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
  await sock.sendMessage(jid, { text: '❌ Compra cancelada.' });
  return enviarMenu(jid, user);
}

// ================= AÇÕES PÓS-COMPRA =================
async function acaoAtivar(jid, id) {
  const pedidoId = id.replace('ativar_', '');
  const pedido = db.orders.find((o) => o.id === pedidoId);
  if (!pedido) return sock.sendMessage(jid, { text: '⚠️ Pedido não encontrado.' });
  await sock.sendMessage(jid, {
    text: `▶️ *Link de ativação:*\n\n${pedido.link}\n\nToque no link acima para abrir.`
  });
}

async function acaoCopiar(jid, id, tipo) {
  const pedidoId = id.replace(`copiar_${tipo}_`, '');
  const pedido = db.orders.find((o) => o.id === pedidoId);
  if (!pedido) return sock.sendMessage(jid, { text: '⚠️ Pedido não encontrado.' });

  if (tipo === 'email') {
    await sock.sendMessage(jid, {
      text: `📋 *E-mail:*\n\`${pedido.email}\`\n\nSegure para copiar.`
    });
  } else {
    await sock.sendMessage(jid, {
      text: `🔑 *Senha:*\n\`${pedido.senha}\`\n\nSegure para copiar.`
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
        sock.sendMessage(jid, { text: '⏳ Tempo esgotado! Conversão cancelada.' });
        enviarMenu(jid, user);
      }
    }, db.settings.timeoutBonusMs)
  };

  await sock.sendMessage(jid, {
    text:
`⏳ *Você possui R$ ${fmt(user.bonus)} em bônus.*
Informe a quantidade que deseja converter em saldo.
Você tem 80 segundos para responder.`
  });
}

async function avisoConversaoInvalida(jid) {
  return sock.sendMessage(jid, {
    text: `⚠️ *Valor inválido!* Digite apenas números. Exemplo: *1* ou *1,50*.`
  });
}

async function processarConversaoBonus(numero, jid, user, texto) {
  const valor = parseFloat(String(texto).replace(',', '.'));

  if (isNaN(valor) || valor <= 0) {
    return avisoConversaoInvalida(jid);
  }

  if (valor < 1) {
    return sock.sendMessage(jid, {
      text: `⚠️ *Valor menor que o permitido!*\nDigite o valor exato a partir de *R$ 1,00*.`
    });
  }

  if (valor > user.bonus) {
    return sock.sendMessage(jid, {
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
    return sock.sendMessage(jid, { text: '⚠️ Nenhuma conversão pendente.' });
  }
  const { valor } = st.dados;
  const saldoAnterior = user.saldo;
  user.saldo += valor;
  user.bonus -= valor;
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
  await sock.sendMessage(jid, { text: '❌ Conversão cancelada.' });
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

  const doc = new PDFDocument({ margin: 40 });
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
  for (const c of compras) {
    doc.fontSize(12).text(`Pedido: #${c.id}`);
    doc.text(`Data: ${c.data} ${c.hora}`);
    doc.text(`Número: ${c.numero}`);
    doc.text(`Produto: ${c.produto}`);
    doc.text(`Valor: R$ ${fmt(c.valor)}`);
    doc.text(`E-mail: ${c.email}`);
    doc.text(`Senha: ${c.senha}`);
    doc.text(`Link: ${c.link}`);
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

// ================= STARTUP =================
(async () => {
  loadLocal();
  await loadMongo();
  await restoreAuthFromMongo();

  // Se já existir sessão registrada salva, reconecta sozinho
  try {
    const credsPath = path.join('./auth', 'creds.json');
    if (fs.existsSync(credsPath)) {
      const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      if (creds.registered) {
        console.log('🔄 Sessão registrada encontrada. Reconectando...');
        iniciarWhats(null, null, false);
      }
    }
  } catch (e) {
    console.log('Sem sessão salva para reconectar.');
  }

  console.log('✅ Bot iniciado. Envie /pair NUMERO no Telegram.');
})();

tg.on('polling_error', (err) => {
  console.error('polling_error:', err.message);
});
