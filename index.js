const express = require('express');
const TelegramBot = require('node-telegram-bot-api');
const makeWASocket = require('@whiskeysockets/baileys').default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');

// ===== SERVIDOR PARA O RENDER NÃO DORMIR =====
const app = express();
app.get('/', (req, res) => res.send('Bot Online'));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Rodando na porta ' + PORT));

// ===== CONFIG TELEGRAM =====
const TG_TOKEN = process.env.TELEGRAM_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID; // seu ID do Telegram (opcional)
const tg = new TelegramBot(TG_TOKEN, { polling: true });

let sock = null;
let conectado = false;

// ===== SIMULAÇÃO DE BANCO (DEPOIS VOCÊ PLUGA O SEU) =====
const usuarios = {}; // chave: numero
function getUser(num) {
  if (!usuarios[num]) {
    usuarios[num] = { numero: num, saldo: 1.0, bonus: 0.0, nome: 'Usuário' };
  }
  return usuarios[num];
}

// ===== TELEGRAM: COMANDO /pair 554499999999 =====
tg.onText(/^\/(pair|parear)\s*(\d+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (ADMIN_ID && String(chatId) !== String(ADMIN_ID)) {
    return tg.sendMessage(chatId, '⛔ Acesso negado.');
  }
  const numero = match[2].replace(/\D/g, '');
  if (conectado) {
    return tg.sendMessage(chatId, '✅ WhatsApp já está conectado.');
  }
  tg.sendMessage(chatId, `⏳ Gerando código de pareamento para ${numero}...`);
  await iniciarWhats(numero, chatId);
});

tg.onText(/^\/status/, (msg) => {
  tg.sendMessage(msg.chat.id, conectado ? '✅ WhatsApp conectado.' : '❌ Desconectado.');
});

// ===== INICIAR WHATSAPP + PEDIR CÓDIGO =====
async function iniciarWhats(numero, chatId) {
  const { state, saveCreds } = await useMultiFileAuthState('./auth');
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: ['Ubuntu', 'Chrome', '110.0.0']
  });

  sock.ev.on('creds.update', saveCreds);

  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const codigo = await sock.requestPairingCode(numero);
        tg.sendMessage(
          chatId,
          `🔑 *Código de pareamento:*\n\`${codigo}\`\n\n📱 Abra o WhatsApp → *Dispositivos Conectados* → *Conectar com número de telefone* → digite o código acima.`,
          { parse_mode: 'Markdown' }
        );
      } catch (e) {
        tg.sendMessage(chatId, '❌ Erro ao gerar código: ' + e.message);
      }
    }, 3000);
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      conectado = true;
      tg.sendMessage(chatId, '✅ WhatsApp conectado com sucesso!');
    }
    if (connection === 'close') {
      conectado = false;
      const motivo = lastDisconnect?.error?.output?.statusCode;
      tg.sendMessage(chatId, `⚠️ Conexão fechada (${motivo || 'sem código'}).`);
    }
  });

  // ===== RECEBER MENSAGENS E BOTÕES DO WHATSAPP =====
  sock.ev.on('messages.upsert', async ({ messages }) => {
    const m = messages[0];
    if (!m.message || m.key.fromMe) return;

    const jid = m.key.remoteJid;
    const numero = jid.split('@')[0];
    const user = getUser(numero);

    // Texto simples
    const texto =
      m.message.conversation ||
      m.message.extendedTextMessage?.text ||
      '';

    // Clique em botão rápido
    const botao =
      m.message.buttonsResponseMessage?.selectedButtonId ||
      m.message.templateButtonReplyMessage?.selectedId ||
      m.message.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;

    // Clique em item de catálogo/lista
    const lista =
      m.message.listResponseMessage?.singleSelectReply?.selectedRowId;

    if (/^(oi|menu|inicio|início)$/i.test(texto.trim())) {
      return enviarMenuPrincipal(jid, user);
    }

    if (botao) {
      const id = extrairId(botao);
      if (id === 'btn_saldo') return enviarMenuPix(jid);
      if (id === 'btn_servicos') return enviarCatalogo(jid);
      if (id === 'btn_conta') return enviarConta(jid, user);
      if (id === 'btn_suporte') return enviarSuporte(jid);
      if (id === 'btn_menu') return enviarMenuPrincipal(jid, user);
    }

    if (lista) {
      if (lista === 'item_steam') return confirmarProduto(jid, user, 'STEAM (JOGOS ALEATÓRIOS)', 4);
      if (lista === 'item_tidal') return confirmarProduto(jid, user, 'TIDAL MUSIC (FAMÍLIA)', 4);
      if (lista === 'item_viki') return confirmarProduto(jid, user, 'VIKI RAKUTEN (PLUS)', 4);
      if (lista === 'item_youtube') return confirmarProduto(jid, user, 'YOUTUBE PREMIUM (LINK DE CONVITE)', 8);
      if (lista === 'item_menu') return enviarMenuPrincipal(jid, user);
    }
  });
}

function extrairId(paramsJson) {
  try {
    return JSON.parse(paramsJson).id;
  } catch {
    return paramsJson;
  }
}

// ===== MENU PRINCIPAL COM BOTÕES EMPILHADOS (IGUAL PRINT) =====
async function enviarMenuPrincipal(jid, user) {
  await sock.sendMessage(jid, {
    text:
`🚀 *STREAMINGS COM PREÇO DE REVENDA!*

Tenha acesso a contas de diversos serviços com preços especiais para uso próprio ou revenda. 💰

⚠️ Reembolso somente em saldo.

━━━━━━━━━━━━━━━━━━━━
👤 *NÚMERO:* ${user.numero}
💰 *SALDO:* R$ ${user.saldo.toFixed(2).replace('.', ',')}
🎁 *BÔNUS:* R$ ${user.bonus.toFixed(2).replace('.', ',')}
━━━━━━━━━━━━━━━━━━━━`,
    footer: 'Toque em uma opção abaixo',
    interactiveButtons: [
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '💸 Adicionar Saldo', id: 'btn_saldo' }) },
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🛍️ Assinaturas Premium', id: 'btn_servicos' }) },
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '👤 Minha conta', id: 'btn_conta' }) },
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🆘 Contato do Suporte', id: 'btn_suporte' }) },
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🏠 Menu Principal', id: 'btn_menu' }) }
    ]
  });
}

// ===== CATÁLOGO "VER SERVIÇOS" (LISTA SUSPENSA IGUAL PRINT) =====
async function enviarCatalogo(jid) {
  await sock.sendMessage(jid, {
    text: '📁 *Ver Serviços*\n\nSelecione um item abaixo:',
    footer: 'Toque para selecionar um item.',
    interactiveButtons: [
      {
        name: 'single_select',
        buttonParamsJson: JSON.stringify({
          title: '📁 Ver Serviços',
          sections: [
            {
              title: 'Assinaturas Disponíveis',
              rows: [
                { title: 'STEAM (JOGOS ALEATÓRIOS)', description: 'R$ 4,00 | Estoque: 13', id: 'item_steam' },
                { title: 'TIDAL MUSIC (FAMÍLIA)', description: 'R$ 4,00 | Estoque: 3', id: 'item_tidal' },
                { title: 'VIKI RAKUTEN (PLUS)', description: 'R$ 4,00 | Estoque: 12', id: 'item_viki' },
                { title: 'YOUTUBE PREMIUM (LINK DE CONVITE)', description: 'R$ 8,00 | Estoque: 4', id: 'item_youtube' },
                { title: '🏠 MENU PRINCIPAL', description: 'Voltar ao início', id: 'item_menu' }
              ]
            }
          ]
        })
      }
    ]
  });
}

// ===== MENU PIX =====
async function enviarMenuPix(jid) {
  await sock.sendMessage(jid, {
    text: '💸 *MENU DE OPÇÕES DE PIX* 💸\n\nEscolha um dos valores disponíveis para recarregar sua conta ou selecione *"Digite outro valor"* para inserir um valor personalizado.',
    footer: 'Selecione um valor',
    interactiveButtons: [
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '💠 PIX R$ 5,00', id: 'pix_5' }) },
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '💠 PIX R$ 8,00', id: 'pix_8' }) },
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '💠 PIX R$ 20,00', id: 'pix_20' }) },
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '✏️ Digite outro valor', id: 'pix_outro' }) }
    ]
  });
}

// ===== MINHA CONTA =====
async function enviarConta(jid, user) {
  await sock.sendMessage(jid, {
    text:
`📋 *SUA CONTA*
━━━━━━━━━━━━━━━━━━━━
👤 *Número:* ${user.numero}
🏷️ *Cargo:* Usuário
💰 *Saldo:* R$ ${user.saldo.toFixed(2).replace('.', ',')}
🎁 *Bônus:* R$ ${user.bonus.toFixed(2).replace('.', ',')}
━━━━━━━━━━━━━━━━━━━━`,
    interactiveButtons: [
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🛍️ Ver Serviços', id: 'btn_servicos' }) },
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🏠 Menu Principal', id: 'btn_menu' }) }
    ]
  });
}

// ===== SUPORTE =====
async function enviarSuporte(jid) {
  await sock.sendMessage(jid, {
    text:
`👤 *SUPORTE OFICIAL*
━━━━━━━━━━━━━━━━━━━━
⚠️ Para dúvidas, pagamentos, acessos ou renovações, fale com o suporte oficial.`,
    interactiveButtons: [
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🏠 Menu Principal', id: 'btn_menu' }) }
    ]
  });
}

// ===== COMPRA SIMULADA =====
async function confirmarProduto(jid, user, nome, preco) {
  if (user.saldo < preco) {
    return sock.sendMessage(jid, {
      text: `❌ *Saldo insuficiente!*\nVocê tem R$ ${user.saldo.toFixed(2)} e precisa de R$ ${preco.toFixed(2)}.`,
      interactiveButtons: [
        { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '💸 Adicionar Saldo', id: 'btn_saldo' }) },
        { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🏠 Menu Principal', id: 'btn_menu' }) }
      ]
    });
  }

  user.saldo -= preco;
  await sock.sendMessage(jid, {
    text:
`✅ *Compra realizada com sucesso!*
━━━━━━━━━━━━━━━━━━━━
📦 *Produto:* ${nome}
💰 *Valor:* R$ ${preco.toFixed(2)}
💳 *Saldo atual:* R$ ${user.saldo.toFixed(2)}
━━━━━━━━━━━━━━━━━━━━`,
    interactiveButtons: [
      { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🏠 Menu Principal', id: 'btn_menu' }) }
    ]
  });
}
