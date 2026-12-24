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

// ================= ESTADO =================
let sock = null;
let conectado = false;
let pareando = false;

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
    canalLink: 'https://whatsapp.com/channel/SEU_CANAL',
    grupoLink: 'https://chat.whatsapp.com/SEU_GRUPO',
    suporteLink: 'https://t.me/contato_suporte'
  }
};

const estados = {}; // numero -> { tipo, dados, timer }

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

// ================= AUTH MONGO (SESSÃO WHATSAPP) =================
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

// ================= USUÁRIOS =================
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

// ================= TELEGRAM =================
function isAdmin(chatId) {
  return !ADMIN_ID || String(chatId) === ADMIN_ID;
}

tg.onText(/^\/start(?:\s+(\d+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return tg.sendMessage(chatId, '⛔ Acesso negado.');
  const numero = match[1];
  if (numero) return iniciarWhats(numero.replace(/\D/g, ''), chatId);
  tg.sendMessage(
    chatId,
`👋 Bot de pareamento WhatsApp

1) Envie: /pair 554499999999 (seu número com DDI+DDD)
2) Ou: /start 554499999999

Comandos admin:
/status — ver conexão
/desconectar — sair da sessão
/saldo NUMERO VALOR — add saldo
/bonus NUMERO VALOR — add bônus
/broadcast TEXTO — enviar a todos
/revoke — apagar sessão local/mongo`
  );
});

tg.onText(/^\/(pair|parear)\s*(\d+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return tg.sendMessage(chatId, '⛔ Acesso negado.');
  const numero = match[2].replace(/\D/g, '');
  if (conectado) return tg.sendMessage(chatId, '✅ WhatsApp já conectado.');
  if (pareando) return tg.sendMessage(chatId, '⏳ Já existe um pareamento em andamento.');
  await iniciarWhats(numero, chatId);
});

tg.onText(/^\/status/, (msg) => {
  if (!isAdmin(msg.chat.id)) return;
  tg.sendMessage(msg.chat.id, conectado ? '✅ WhatsApp conectado.' : '❌ Desconectado.');
});

tg.onText(/^\/desconectar/, async (msg) => {
  if (!isAdmin(msg.chat.id)) return;
  try {
    if (sock) await sock.logout();
  } catch (e) {}
  conectado = false;
  pareando = false;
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
  conectado = false;
  pareando = false;
  tg.sendMessage(msg.chat.id, '✅ Sessão local apagada. Reinicie o serviço e pareie de novo.');
});

// ================= BAILEYS =================
async function iniciarWhats(numero, chatId) {
  pareando = true;
  try {
    await restoreAuthFromMongo();
    const { state, saveCreds } = await useMultiFileAuthState('./auth');
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: true
    });

    sock.ev.on('creds.update', async () => {
      await saveCreds();
      await syncAuthToMongo();
    });

    if (!sock.authState.creds.registered) {
      setTimeout(async () => {
        try {
          const codigo = await sock.requestPairingCode(numero);
          pareando = false;
          tg.sendMessage(
            chatId,
`🔑 *Código de pareamento:* \`${codigo}\`

📱 Abra o WhatsApp → Configurações → Dispositivos Conectados → Conectar com número de telefone → digite o código acima.

⚠️ O código expira rápido. Se der erro, rode /pair novamente.`,
            { parse_mode: 'Markdown' }
          );
        } catch (e) {
          pareando = false;
          tg.sendMessage(chatId, '❌ Erro ao gerar código: ' + e.message);
        }
      }, 3500);
    } else {
      pareando = false;
    }

    sock.ev.on('connection.update', async (u) => {
      const { connection, lastDisconnect } = u;
      if (connection === 'open') {
        conectado = true;
        pareando = false;
        await syncAuthToMongo();
        tg.sendMessage(chatId, '✅ WhatsApp conectado com sucesso!');
      }
      if (connection === 'close') {
        conectado = false;
        pareando = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        tg.sendMessage(chatId, `⚠️ Conexão fechada (${code || 'sem código'}). Envie /pair NUMERO para reconectar.`);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
      const m = messages[0];
      if (!m?.message || m.key.fromMe) return;
      const jid = m.key.remoteJid;
      if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') return;

      const numero = jid.split('@')[0];
      const user = getUser(numero);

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

      await router(numero, jid, user, texto.trim(), botaoId, listaId);
    });
  } catch (e) {
    pareando = false;
    tg.sendMessage(chatId, '❌ Erro Baileys: ' + e.message);
  }
}

function parseParamsId(paramsJson) {
  if (!paramsJson) return null;
  try {
    return JSON.parse(paramsJson).id;
  } catch {
    return paramsJson;
  }
}

// ================= ENVIO DE MENSAGENS =================
async function sendButtons(jid, text, footer, buttons) {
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
    // Fallback texto se o cliente não renderizar buttonsMessage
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

  // Se está esperando valor (PIX ou bônus), texto vira número; botão vira erro NaN
  if (st?.tipo === 'AGUARDANDO_VALOR_PIX') {
    if (botaoId || listaId) return avisoValorInvalidoPix(numero, jid);
    return processarValorPix(numero, jid, user, texto);
  }

  if (st?.tipo === 'AGUARDANDO_CONVERSAO_BONUS') {
    if (botaoId || listaId) return avisoConversaoInvalida(numero, jid, user);
    return processarConversaoBonus(numero, jid, user, texto);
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

  // Fallback
  return enviarMenu(jid, user);
}

// ================= MENU PRINCIPAL =================
async function enviarMenu(jid, user) {
  await sendButtons(
    jid,
`🚀 *STREAMINGS COM PREÇO DE REVENDA!*

Tenha acesso a contas de diversos serviços com preços especiais para uso próprio ou revenda. 💰

⚠️ Reembolso somente em saldo.

━━━━━━━━━━━━━━━━━━━━
👤 *NÚMERO:* ${user.numero}
💰 *SALDO:* R$ ${fmt(user.saldo)}
🎁 *BÔNUS:* R$ ${fmt(user.bonus)}
━━━━━━━━━━━━━━━━━━━━`,
    'Toque em uma opção abaixo',
    [
      { id: 'btn_saldo', text: '💸 Adicionar Saldo' },
      { id: 'btn_servicos', text: '🛍️ Assinaturas Premium' },
      { id: 'btn_conta', text: '👤 Minha conta' },
      { id: 'btn_associado', text: '💼 Área do Associado' },
      { id: 'btn_suporte', text: '🆘 Contato do Suporte' },
      { id: 'btn_criador', text: '👨‍💻 Criador do Bot' }
    ]
  );
}

// ================= BOTÕES =================
async function handleBotao(numero, jid, user, id) {
  if (id === 'btn_saldo') return enviarMenuPix(jid);
  if (id === 'btn_servicos') return enviarCatalogo(jid);
  if (id === 'btn_conta') return enviarConta(jid, user);
  if (id === 'btn_associado') return enviarAssociado(jid);
  if (id === 'btn_suporte') return enviarSuporte(jid);
  if (id === 'btn_criador') return enviarCriador(jid);
  if (id === 'btn_menu') return enviarMenu(jid, user);

  if (id === 'btn_minhas_compras') return enviarMinhasCompras(jid, user);
  if (id === 'btn_resgatar') return iniciarResgate(jid, user);

  if (id.startsWith('pix_')) return escolherPix(numero, jid, user, id);
  if (id === 'pix_confirmar_sim') return confirmarPix(numero, jid, user);
  if (id === 'pix_confirmar_nao') return cancelarPix(numero, jid, user);

  if (id.startsWith('confirmar_compra_')) return confirmarCompra(numero, jid, user, id);
  if (id.startsWith('cancelar_compra_')) return cancelarCompra(numero, jid, user);

  if (id === 'conf_conv_sim') return confirmarConversao(numero, jid, user);
  if (id === 'conf_conv_nao') return cancelarConversao(numero, jid, user);

  if (id === 'btn_pix_copiar') return copiarPix(jid);
  if (id === 'btn_pix_pago') return confirmarPix(numero, jid, user);

  return enviarMenu(jid, user);
}

// ================= PIX =================
async function enviarMenuPix(jid) {
  await sendButtons(
    jid,
`💸 *MENU DE OPÇÕES DE PIX* 💸

Escolha um dos valores disponíveis para recarregar sua conta ou selecione *"Digite outro valor"* para inserir um valor personalizado.`,
    'Selecione uma opção',
    [
      { id: 'pix_5', text: '💠 PIX R$ 5,00' },
      { id: 'pix_8', text: '💠 PIX R$ 8,00' },
      { id: 'pix_20', text: '💠 PIX R$ 20,00' },
      { id: 'pix_outro', text: '✏️ Digite outro valor' }
    ]
  );
}

async function escolherPix(numero, jid, user, id) {
  const mapa = { pix_5: 5, pix_8: 8, pix_20: 20 };
  if (id === 'pix_outro') {
    limparEstado(numero);
    estados[numero] = { tipo: 'AGUARDANDO_VALOR_PIX' };
    return sock.sendMessage(jid, {
      text: `✏️ *Digite abaixo o valor exato* que deseja recarregar.\n\n📌 Exemplo: *15,50*`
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
    return avisoValorInvalidoPix(numero, jid);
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

async function avisoValorInvalidoPix(numero, jid) {
  return sock.sendMessage(jid, {
    text:
`⚠️ *Valor inválido!*

Digite apenas números. Exemplo: *15,50*`
  });
}

async function gerarPix(jid, user, valor) {
  const idCompra = String(Date.now()).slice(-12);
  const expira = new Date(Date.now() + 30 * 60 * 1000);
  const venc = expira.toLocaleString('pt-BR');
  const pixCode = `00020126580014BR.GOV.BCB.PIX0136${idCompra}520400005303986540${valor.toFixed(2)}5802BR5913DOGUINHA6009SAO PAULO62070503***6304ABCD`;

  estados[user.numero] = {
    tipo: 'PIX_GERADO',
    dados: { idCompra, valor, pixCode, expiraEm: expira.getTime() }
  };

  try {
    const qrBuffer = await QRCode.toBuffer(pixCode);
    await sock.sendMessage(jid, {
      image: qrBuffer,
      caption:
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

🔑 *O código PIX foi enviado abaixo para facilitar o pagamento!*

\`${pixCode}\``
    });
  } catch (e) {
    await sock.sendMessage(jid, { text: 'Erro ao gerar QR Code.' });
  }

  await sendButtons(
    jid,
    'Toque em uma opção abaixo para o PIX:',
    'Pagamento PIX',
    [
      { id: 'btn_pix_copiar', text: '📋 Copiar Código PIX' },
      { id: 'btn_pix_pago', text: '✅ Já Paguei' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ]
  );
}

async function copiarPix(jid) {
  return sock.sendMessage(jid, {
    text: '📋 *Código PIX copiado!*\n\nSe não copiou automaticamente, segure o código da mensagem anterior e copie.'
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
    ]
  );
}

async function cancelarPix(numero, jid, user) {
  limparEstado(numero);
  await sock.sendMessage(jid, { text: '❌ PIX cancelado.' });
  return enviarMenu(jid, user);
}

// ================= CATÁLOGO / SERVIÇOS =================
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
    [
      {
        title: 'Assinaturas Disponíveis',
        rows
      }
    ]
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
      ]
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
      ]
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
    ]
  );
}

async function confirmarCompra(numero, jid, user, id) {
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
      { id: `copiar_senha_${pedido.id}`, text: '🔑 Copiar Senha' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ]
  );

  await sendButtons(
    jid,
    'O que deseja fazer agora?',
    'Pós-compra',
    [
      { id: 'btn_conta', text: '👤 Minha Conta' },
      { id: 'btn_servicos', text: '🛍️ Ver Serviços' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ]
  );
}

async function cancelarCompra(numero, jid, user) {
  limparEstado(numero);
  await sock.sendMessage(jid, { text: '❌ Compra cancelada.' });
  return enviarMenu(jid, user);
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
    ]
  );
}

// ================= RESGATAR BÔNUS =================
async function iniciarResgate(jid, user) {
  if (user.bonus <= 0) {
    return sendButtons(
      jid,
`🎁 *Você possui R$ 0,00 em bônus.*

No momento não há bônus disponível para conversão em saldo.`,
      'Escolha uma opção',
      [
        { id: 'btn_saldo', text: '💸 Adicionar Saldo' },
        { id: 'btn_servicos', text: '📁 Ver Serviços' },
        { id: 'btn_menu', text: '🏠 Menu Principal' }
      ]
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

async function avisoConversaoInvalida(numero, jid, user) {
  return sock.sendMessage(jid, {
    text: `⚠️ *Valor inválido!* Digite apenas números. Exemplo: *1* ou *1,50*.`
  });
}

async function processarConversaoBonus(numero, jid, user, texto) {
  const valor = parseFloat(String(texto).replace(',', '.'));

  if (isNaN(valor) || valor <= 0) {
    return avisoConversaoInvalida(numero, jid, user);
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
    ]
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
    ]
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
      ]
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
      ]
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
async function enviarAssociado(jid) {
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
    ]
  );
}

async function enviarSuporte(jid) {
  await sendButtons(
    jid,
`👤 *SUPORTE OFICIAL*
━━━━━━━━━━━━━━━━━━━━
⚠️ Para dúvidas, pagamentos, acessos, materiais, renovações ou qualquer outro assunto, fale apenas pelo canal oficial.`,
    'Escolha uma opção',
    [
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ]
  );
}

async function enviarCriador(jid) {
  await sendButtons(
    jid,
`👨‍💻 *CRIADOR*
━━━━━━━━━━━━━━━━━━━━
Fale com o criador pelo suporte oficial.`,
    'Escolha uma opção',
    [
      { id: 'btn_suporte', text: '🆘 Suporte' },
      { id: 'btn_menu', text: '🏠 Menu Principal' }
    ]
  );
}

// ================= STARTUP =================
(async () => {
  loadLocal();
  await loadMongo();
  console.log('✅ Bot iniciado. Envie /pair NUMERO no Telegram.');
})();

// fallback polling error
tg.on('polling_error', (err) => {
  console.error('polling_error:', err.message);
});
