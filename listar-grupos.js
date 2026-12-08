require("dotenv").config();
const { TelegramClient } = require("telegram");
const { StoreSession } = require("telegram/sessions");

const api_id = parseInt(process.env.TELEGRAM_API_ID);
const api_hash = process.env.TELEGRAM_API_HASH;
const stringSession = new StoreSession("sessao_ofertas");

async function listarGrupos() {
    const client = new TelegramClient(stringSession, api_id, api_hash, {
        connectionRetries: 5,
        useWSS: false,
        dcId: 2,
    });

    await client.connect();
    console.log("\nA carregar a lista dos seus grupos e canais do Telegram...\n");

    // Puxa as conversas/diálogos recentes da sua conta
    const dialogs = await client.getDialogs({});

    console.log("==================================================");
    console.log(" LISTA DE GRUPOS E CANAIS DISPONÍVEIS:");
    console.log("==================================================");

    for (const dialog of dialogs) {
        // Filtra apenas para mostrar grupos, supergrupos ou canais (ignora chats privados com pessoas)
        if (dialog.isGroup || dialog.isChannel) {
            console.log(`Nome: ${dialog.title}`);
            console.log(`ID:   ${dialog.id.toString()}`);
            console.log("--------------------------------------------------");
        }
    }
    console.log("\nCopie o ID do grupo de ofertas desejado e cole no seu arquivo .env!");
    process.exit(0);
}

listarGrupos();