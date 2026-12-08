require("dotenv").config();
const { TelegramClient } = require("telegram");
const { StoreSession } = require("telegram/sessions");
const { NewMessage } = require("telegram/events");
const input = require("input");
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const { URL } = require("url");
const http = require("http");


/* ============================================================
 * CONFIGURAÇÃO (.env)
 * ============================================================
 * Variáveis novas (todas opcionais):
 *   LINKS_DESCONHECIDOS = manter | remover | descartar_oferta   (padrão: manter)
 *       manter            → o link desconhecido segue na mensagem, exatamente como veio
 *       remover           → o link desconhecido é tirado do texto, o resto da oferta é postado
 *       descartar_oferta  → qualquer oferta com link desconhecido não é postada
 *   LINK_APELIDO        = texto clicável no lugar do link        (padrão: Clique aqui para comprar)
 *                         Deixe vazio (LINK_APELIDO=) para mostrar o link completo.
 *   DEBUG_EVENTOS       = true | false                           (padrão: false) mostra CADA mensagem recebida e por que foi ignorada
 *   DRY_RUN             = true | false                           (padrão: false) simula: loga mas NÃO envia
 *   DEDUP_HORAS         = horas para não repostar a mesma oferta (padrão: 6; 0 desliga)
 *   ATRASO_ENVIO_MS     = pausa entre envios a grupos distintos  (padrão: 1500)
 *   ML_SOCIAL_MODO      = primeiro | estrito                     (padrão: primeiro)
 *   KABUM_FORMATO       = direto | awin                          (padrão: direto)
 *   KABUM_AWIN_MID      = ID do anunciante KaBuM na Awin         (padrão: 17729)
 * ============================================================ */

const TAGS_AFILIADOS = {
    amazon: process.env.AMAZON_TAG || "",
    shopee: process.env.SHOPEE_AFFILIATE_ID || "",
    magalu: process.env.MAGALU_STORE_NAME || "",
    mercadolivre_word: process.env.MERCADOLIVRE_MATT_WORD || "",
    mercadolivre_tool: process.env.MERCADOLIVRE_MATT_TOOL || "",
    mercadolivre_social: process.env.MERCADOLIVRE_SOCIAL || "",
    kabum_affid: process.env.KABUM_AFFID || ""
};

const MODOS_DESCONHECIDOS = ["manter", "remover", "descartar_oferta"];
const MODO_DESCONHECIDOS = (process.env.LINKS_DESCONHECIDOS || "manter").trim().toLowerCase();
if (!MODOS_DESCONHECIDOS.includes(MODO_DESCONHECIDOS)) {
    console.error(`Erro: LINKS_DESCONHECIDOS inválido ("${MODO_DESCONHECIDOS}"). Use: ${MODOS_DESCONHECIDOS.join(" | ")}`);
    process.exit(1);
}

// Como achar o produto em páginas /social/ do Mercado Livre (vitrines com vários produtos):
//   primeiro → usa o primeiro produto de catálogo (/p/MLB...) da página, que é o produto do link (padrão)
//   estrito  → só aceita se houver exatamente um produto na página (descarta nos demais casos)
const ML_SOCIAL_MODO = (process.env.ML_SOCIAL_MODO || "primeiro").trim().toLowerCase();

const KABUM_FORMATO = (process.env.KABUM_FORMATO || "direto").trim().toLowerCase();
const KABUM_AWIN_MID = (process.env.KABUM_AWIN_MID || "17729").trim();

const LINK_APELIDO = process.env.LINK_APELIDO === undefined
    ? "Clique aqui para comprar"
    : process.env.LINK_APELIDO.trim();
const DEBUG_EVENTOS = /^(1|true|sim|yes)$/i.test((process.env.DEBUG_EVENTOS || "").trim());
const DRY_RUN = /^(1|true|sim|yes)$/i.test((process.env.DRY_RUN || "").trim());
const DEDUP_HORAS = Number.isFinite(parseFloat(process.env.DEDUP_HORAS)) ? parseFloat(process.env.DEDUP_HORAS) : 6;
const ATRASO_ENVIO_MS = Number.isFinite(parseInt(process.env.ATRASO_ENVIO_MS)) ? parseInt(process.env.ATRASO_ENVIO_MS) : 1500;

const api_id = parseInt(process.env.TELEGRAM_API_ID);
const api_hash = process.env.TELEGRAM_API_HASH;

const gruposPermitidos = process.env.GRUPOS_MONITORADOS
    ? process.env.GRUPOS_MONITORADOS.split(",").map(id => id.trim()).filter(Boolean)
    : [];

const gruposRepost = process.env.GRUPOS_REPOST
    ? process.env.GRUPOS_REPOST.split(",").map(id => id.trim()).filter(Boolean)
    : [];

// [DIAGNÓSTICO] Ligado no modo --testar: mostra cada salto do redirecionamento
const MODO_DIAGNOSTICO = process.argv.includes("--testar");
const log = (msg) => { if (MODO_DIAGNOSTICO) console.log(msg); };

if (!MODO_DIAGNOSTICO && (!api_id || !api_hash)) {
    console.error("Erro: Credenciais do Telegram não encontradas no .env!");
    process.exit(1);
}

//SUPABASE
const { createClient } = require("@supabase/supabase-js");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim();
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const SUPABASE_TABELA = (process.env.SUPABASE_TABELA || "ofertas").trim();
const SUPABASE_BUCKET = (process.env.SUPABASE_BUCKET || "imagens-ofertas").trim();

const PORTA = parseInt(process.env.PORTA || process.env.PORT || "3000", 10);

const supabase = (SUPABASE_URL && SUPABASE_KEY)
    ? createClient(SUPABASE_URL, SUPABASE_KEY)
    : null;

const downloadDir = path.join(__dirname, "downloads");
if (!fs.existsSync(downloadDir)) {
    fs.mkdirSync(downloadDir);
}

// Todo link de domínio desconhecido é anotado aqui (uma linha JSON por link),
// para você descobrir quais domínios vale a pena suportar ou bloquear no futuro.
const arquivoDesconhecidos = path.join(__dirname, "desconhecidos.jsonl");

//const stringSession = new StoreSession("sessao_ofertas"); //antigo
const { StringSession } = require("telegram/sessions");
const stringSession = new StringSession((process.env.TELEGRAM_SESSION || "").trim());

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const HEADERS_NAVEGADOR = {
    "User-Agent": USER_AGENT,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7"
};

/* ============================================================
 * CLASSIFICAÇÃO DE DOMÍNIOS
 * ============================================================
 * "Loja final"  = domínio onde o produto realmente está (aí a gente converte).
 * "Encurtador"  = domínio que só redireciona (aí a gente precisa expandir).
 * Qualquer outro domínio é DESCONHECIDO.
 * ============================================================ */

const ENCURTADORES_AMAZON = ["amzn.to", "a.co", "link.amazon", "amzlinks.in"];
const ENCURTADORES_ML = ["meli.la", "mercadolivre.com", "www.mercadolivre.com"]; // mercadolivre.com/sec/... é link curto
const ENCURTADORES_SHOPEE = ["shp.ee", "shope.ee", "s.shopee.com.br"];

const ehHostAmazonLoja = (h) => /(^|\.)amazon\.com\.br$/.test(h);
const ehHostMLLoja = (h) => /(^|\.)mercadolivre\.com\.br$/.test(h);
const ehHostKabum = (h) => /(^|\.)kabum\.com\.br$/.test(h);
const ehHostMagalu = (h) => /(^|\.)(magazineluiza\.com\.br|magazinevoce\.com\.br)$/.test(h);
const ehHostShopeeLoja = (h) => h === "shopee.com.br" || h === "www.shopee.com.br";

const ehHostLojaFinal = (h) =>
    ehHostAmazonLoja(h) || ehHostMLLoja(h) || ehHostKabum(h) || ehHostMagalu(h) || ehHostShopeeLoja(h);

const ehEncurtadorConhecido = (h) =>
    ENCURTADORES_AMAZON.includes(h) || ENCURTADORES_ML.includes(h) || ENCURTADORES_SHOPEE.includes(h);

/* ============================================================
 * UTILITÁRIOS
 * ============================================================ */

/** Remove da URL todos os parâmetros cujo nome casa com o regex */
function removerParametros(urlObj, regex) {
    for (const k of [...urlObj.searchParams.keys()]) {
        if (regex.test(k)) urlObj.searchParams.delete(k);
    }
}

/** Procura um redirecionamento feito via HTML (meta refresh / JavaScript / canonical) */
function extrairRedirectDoHtml(html, base) {
    const padroes = [
        /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'>\s]+)/i,
        /(?:window\.|document\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i,
        /location\.replace\(\s*["']([^"']+)["']/i,
        /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
    ];
    for (const p of padroes) {
        const m = html.match(p);
        if (m && m[1]) {
            try { return new URL(m[1].replace(/&amp;/g, "&"), base).toString(); } catch { }
        }
    }
    return null;
}

/** Busca um padrão em todas as URLs da cadeia de redirecionamento (já decodificadas), da última para a primeira */
function buscarNaCadeia(cadeia, regex) {
    for (const u of [...cadeia].reverse()) {
        let texto = u;
        try { texto = decodeURIComponent(u); } catch { }
        const m = texto.match(regex);
        if (m) return m;
    }
    return null;
}

/** Anota um link desconhecido em desconhecidos.jsonl */
function registrarDesconhecido(info, contexto = {}) {
    if (MODO_DIAGNOSTICO) return;
    try {
        const linha = JSON.stringify({
            data: new Date().toISOString(),
            dominio: info.dominio,
            linkOriginal: info.linkOriginal,
            urlExpandida: info.urlExpandida,
            ...contexto
        });
        fs.appendFileSync(arquivoDesconhecidos, linha + "\n");
    } catch (e) {
        console.log(`> Não consegui gravar em desconhecidos.jsonl: ${e.message}`);
    }
}

/* ============================================================
 * EXPANSÃO DE LINKS CURTOS
 * ============================================================ */

/**
 * Segue os redirecionamentos (HTTP 301/302/307/308) até chegar numa loja conhecida.
 * - Para assim que chega numa loja final.
 * - Detecta loops (A → B → A).
 * - Só tenta "adivinhar" redirecionamento dentro do HTML para encurtadores conhecidos,
 *   para não sair vagando por páginas de domínios desconhecidos.
 */
async function expandirUrlCurta(urlEncurtada, maxSaltos = 10) {
    const cadeia = [urlEncurtada];
    const visitados = new Set([urlEncurtada]);
    let atual = urlEncurtada;

    for (let i = 0; i < maxSaltos; i++) {
        let host;
        try {
            host = new URL(atual).hostname.toLowerCase();
        } catch {
            break;
        }

        if (ehHostLojaFinal(host)) break;

        let resposta;
        try {
            resposta = await fetch(atual, {
                method: "GET",
                redirect: "manual",
                signal: AbortSignal.timeout(10000),
                headers: HEADERS_NAVEGADOR
            });
        } catch (e) {
            log(`   ✖ salto ${i}: erro ao acessar ${atual} → ${e.cause?.code || ""} ${e.message}`);
            break;
        }

        const location = resposta.headers.get("location");
        log(`   • salto ${i}: HTTP ${resposta.status} ${atual}${location ? `\n       Location: ${location}` : ""}`);
        let proxima = null;

        if (resposta.status >= 300 && resposta.status < 400 && location) {
            try { proxima = new URL(location, atual).toString(); } catch { break; }
        } else if (resposta.ok && ehEncurtadorConhecido(host)) {
            const html = (await resposta.text()).slice(0, 200000);
            proxima = extrairRedirectDoHtml(html, atual);
            if (!proxima && MODO_DIAGNOSTICO) {
                //const arq = path.join(downloadDir, `debug_${host}_${Date.now()}.html`);
                //fs.writeFileSync(arq, html);
                log(`       Nenhum redirecionamento encontrado no HTML. Salvo em: ${arq}`);
            }
        } else if (!resposta.ok) {
            log(`       Resposta de erro/bloqueio (HTTP ${resposta.status}).`);
        }

        if (!proxima || visitados.has(proxima)) {
            if (proxima) log(`       Loop de redirecionamento detectado, parando.`);
            break;
        }
        visitados.add(proxima);
        cadeia.push(proxima);
        atual = proxima;
    }

    return { urlFinal: atual, cadeia };
}

/* ============================================================
 * AMAZON
 * ============================================================ */

/** Tenta extrair o ASIN do HTML quando o redirecionamento passa por uma página intermediária */
async function extrairAsinViaHtml(url) {
    try {
        const resposta = await fetch(url, {
            signal: AbortSignal.timeout(12000),
            headers: HEADERS_NAVEGADOR
        });
        const html = await resposta.text();
        const padroes = [
            /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=[\/?&#"']|$)/i,
            /["']asin["']\s*[:=]\s*["']([A-Z0-9]{10})["']/i,
            /data-asin=["']([A-Z0-9]{10})["']/i,
            /\/(B0[A-Z0-9]{8})(?=[\/?&#"']|$)/i
        ];
        for (const p of padroes) {
            const m = html.match(p);
            if (m && m[1]) return m[1].toUpperCase();
        }
    } catch (e) {
        log(`   ✖ Falha ao inspecionar HTML da Amazon: ${e.message}`);
    }
    return null;
}

async function converterAmazon(urlObj, urlExpandida, cadeia) {
    if (!TAGS_AFILIADOS.amazon) {
        console.log("> Falta AMAZON_TAG no .env.");
        return { loja: "AMAZON (sem configuração)", status: "sem_configuracao", linkFinal: null };
    }

    const matchAsin =
        buscarNaCadeia(cadeia, /\/(?:dp|gp\/product|gp\/aw\/d|d|exec\/obidos\/ASIN|o\/ASIN)\/([A-Z0-9]{10})(?=[\/?&#]|$)/i) ||
        buscarNaCadeia(cadeia, /[?&](?:asin|pd_rd_i|creativeASIN)=([A-Z0-9]{10})(?=[&#]|$)/i) ||
        buscarNaCadeia(cadeia, /\/(B0[A-Z0-9]{8})(?=[\/?&#]|$)/i);

    let asin = matchAsin ? matchAsin[1].toUpperCase() : null;
    if (!asin) asin = await extrairAsinViaHtml(urlExpandida);

    if (asin) {
        return {
            loja: "AMAZON",
            status: "ok",
            linkFinal: `https://www.amazon.com.br/dp/${asin}?tag=${TAGS_AFILIADOS.amazon}`
        };
    }

    // Sem ASIN (página de busca, categoria, lista...): mantém a URL, limpa o rastreio alheio e põe a sua tag
    removerParametros(urlObj, /^(tag|linkCode|linkId|ascsubtag|creative|creativeASIN|camp|ref_|language)$/i);
    urlObj.searchParams.set("tag", TAGS_AFILIADOS.amazon);
    return { loja: "AMAZON (sem ASIN)", status: "ok", linkFinal: urlObj.toString() };
}

/* ============================================================
 * MERCADO LIVRE
 * ============================================================ */

/**
 * Procura o ID de catálogo (/p/MLB...) ou de anúncio (MLB...) num texto (URL, cadeia de URLs ou HTML).
 * exigirUnico = true → só aceita se houver EXATAMENTE UM produto distinto no texto.
 *   Usado para páginas /social/ (vitrines com vários produtos), onde pegar "o primeiro MLB"
 *   poderia apontar para um produto que não é o da oferta.
 */
function extrairIdProdutoML(texto, { exigirUnico = false } = {}) {
    if (!texto) return null;
    let dec = texto;
    try { dec = decodeURIComponent(texto); } catch { }

    const catalogos = [...dec.matchAll(/\/p\/(MLB\d{5,})/gi)].map(m => m[1].toUpperCase());
    const numeros = [...dec.matchAll(/\bMLB-?(\d{6,})\b/gi)].map(m => m[1]);

    if (exigirUnico) {
        const unicos = new Set([...numeros, ...catalogos.map(c => c.slice(3))]);
        if (unicos.size !== 1) {
            const amostra = [...unicos].slice(0, 8).map(n => `MLB${n}`).join(", ");
            log(`   ⚠ ${unicos.size === 0 ? "Nenhum produto" : `${unicos.size} produtos`} na página${amostra ? ` (${amostra})` : ""} → ambíguo, descartado.`);
            return null;
        }
        const id = [...unicos][0];
        return catalogos.includes(`MLB${id}`)
            ? { tipo: "catalogo", id: `MLB${id}` }
            : { tipo: "anuncio", id };
    }

    if (catalogos.length) return { tipo: "catalogo", id: catalogos[0] };
    if (numeros.length) return { tipo: "anuncio", id: numeros[0] };
    return null;
}

/** Baixa a página /social/ e descobre qual é o produto do link */
async function buscarProdutoEmPaginaSocialML(urlSocial) {
    try {
        const resposta = await fetch(urlSocial, {
            signal: AbortSignal.timeout(12000),
            headers: HEADERS_NAVEGADOR
        });
        if (!resposta.ok) return null;
        const html = await resposta.text();

        if (ML_SOCIAL_MODO === "estrito") {
            return extrairIdProdutoML(html, { exigirUnico: true });
        }

        // Modo "primeiro": o produto do link é o primeiro /p/MLB... que aparece na página
        let dec = html;
        try { dec = decodeURIComponent(html); } catch { }
        const catalogos = [...new Set([...dec.matchAll(/\/p\/(MLB\d{5,})/gi)].map(m => m[1].toUpperCase()))];
        if (catalogos.length === 0) return null;
        log(`   ℹ Página /social/ com ${catalogos.length} produto(s) de catálogo; usando o primeiro: ${catalogos[0]}` +
            (catalogos.length > 1 ? ` (outros: ${catalogos.slice(1, 4).join(", ")}${catalogos.length > 4 ? ", ..." : ""})` : ""));
        return { tipo: "catalogo", id: catalogos[0] };
    } catch (e) {
        log(`   ✖ Falha ao ler página /social/ do ML: ${e.message}`);
        return null;
    }
}

/**
 * Detecta se o link (ou algum salto da cadeia) já é um link de divulgação GERADO PELO MERCADO LIVRE
 * para a SUA conta: tem matt_tool e matt_word iguais aos do .env.
 * Esses links (meli.la/... → /social/<sua loja>?...&ref=...) já trazem o nome da sua loja na página
 * e o rastreio correto, então são mantidos exatamente como vieram.
 */
function ehLinkProprioML(cadeia) {
    for (const u of cadeia) {
        try {
            const q = new URL(u).searchParams;
            if (q.get("matt_tool") === TAGS_AFILIADOS.mercadolivre_tool &&
                q.get("matt_word") === TAGS_AFILIADOS.mercadolivre_word) {
                return true;
            }
        } catch { }
    }
    return false;
}

async function converterMercadoLivre(urlObj, urlExpandida, cadeia, urlInput) {
    if (!TAGS_AFILIADOS.mercadolivre_word || !TAGS_AFILIADOS.mercadolivre_tool) {
        console.log("> Faltam MERCADOLIVRE_MATT_WORD e/ou MERCADOLIVRE_MATT_TOOL no .env");
        return { loja: "ML (sem configuração)", status: "sem_configuracao", linkFinal: null };
    }

    // Link já gerado por você no painel do ML: não mexe (preserva o banner da sua loja e o ref do produto)
    if (ehLinkProprioML(cadeia)) {
        return { loja: "MERCADO LIVRE (link próprio, mantido)", status: "ok", linkFinal: urlInput };
    }

    const params = new URLSearchParams();
    params.set("matt_word", TAGS_AFILIADOS.mercadolivre_word);
    params.set("matt_tool", TAGS_AFILIADOS.mercadolivre_tool);
    params.set("forceInApp", "true");
    const sufixo = `?${params.toString()}`;

    // 1) ID direto na cadeia de URLs (mais confiável)
    let produtoML = extrairIdProdutoML([...cadeia].reverse().join(" "));

    // 2) Página /social/ (vitrine de outro afiliado): só aceita se o produto for inequívoco
    if (!produtoML && urlObj.pathname.startsWith("/social/")) {
        produtoML = await buscarProdutoEmPaginaSocialML(urlExpandida);
    }

    if (produtoML?.tipo === "catalogo") {
        return { loja: "MERCADO LIVRE", status: "ok", linkFinal: `https://www.mercadolivre.com.br/p/${produtoML.id}${sufixo}` };
    }
    if (produtoML?.tipo === "anuncio") {
        return { loja: "MERCADO LIVRE", status: "ok", linkFinal: `https://produto.mercadolivre.com.br/MLB-${produtoML.id}${sufixo}` };
    }

    console.log(`> Não consegui identificar com segurança o produto MLB em ${urlExpandida}. Link descartado.`);
    return { loja: "MERCADO LIVRE (produto não identificado)", status: "falha", linkFinal: null };
}

/* ============================================================
 * KABUM (programa de afiliados via Awin)
 * ============================================================ */

function converterKabum(urlObj) {
    if (!TAGS_AFILIADOS.kabum_affid) {
        console.log("> Falta KABUM_AFFID no .env para converter link da KaBuM.");
        return { loja: "KABUM (sem configuração)", status: "sem_configuracao", linkFinal: null };
    }

    // Remove rastreio de terceiros (utm_*, awc, aw_*, sv*, gclid, fbclid)
    removerParametros(urlObj, /^(utm_|aw|sv|gclid$|fbclid$)/i);

    if (KABUM_FORMATO === "awin") {
        // Deep link padrão da Awin: https://www.awin1.com/cread.php?awinmid=...&awinaffid=...&ued=<url>
        const destino = urlObj.toString();
        const linkAwin = `https://www.awin1.com/cread.php?awinmid=${encodeURIComponent(KABUM_AWIN_MID)}` +
            `&awinaffid=${encodeURIComponent(TAGS_AFILIADOS.kabum_affid)}` +
            `&ued=${encodeURIComponent(destino)}`;
        return { loja: "KABUM", status: "ok", linkFinal: linkAwin };
    }

    urlObj.searchParams.set("aw_affid", TAGS_AFILIADOS.kabum_affid);
    urlObj.searchParams.set("sv1", "affiliate");
    urlObj.searchParams.set("sv_campaign_id", TAGS_AFILIADOS.kabum_affid);
    return { loja: "KABUM", status: "ok", linkFinal: urlObj.toString() };
}

/* ============================================================
 * SHOPEE
 * ============================================================ */

function converterShopee(urlObj) {
    if (!TAGS_AFILIADOS.shopee) {
        console.log("> Falta SHOPEE_AFFILIATE_ID no .env.");
        return { loja: "SHOPEE (sem configuração)", status: "sem_configuracao", linkFinal: null };
    }
    // ATENÇÃO: formato não verificado com a documentação da Shopee. Confira no seu painel de afiliados.
    urlObj.searchParams.set("smtt", TAGS_AFILIADOS.shopee);
    urlObj.searchParams.set("af_site_id", TAGS_AFILIADOS.shopee);
    return { loja: "SHOPEE", status: "ok", linkFinal: urlObj.toString() };
}

/* ============================================================
 * MAGAZINE LUIZA / MAGAZINE VOCÊ
 * ============================================================ */

function converterMagalu(urlObj, host) {
    if (!TAGS_AFILIADOS.magalu) {
        console.log("> Falta MAGALU_STORE_NAME no .env.");
        return { loja: "MAGAZINE LUIZA (sem configuração)", status: "sem_configuracao", linkFinal: null };
    }

    if (host.endsWith("magazinevoce.com.br")) {
        // magazinevoce.com.br/<LOJA>/<produto>/p/<id>/... → troca <LOJA> pela sua
        const partes = urlObj.pathname.split("/").filter(Boolean);
        if (partes.length > 1) {
            partes[0] = TAGS_AFILIADOS.magalu;
            urlObj.pathname = "/" + partes.join("/");
        }
    } else {
        // ATENÇÃO: parâmetro não verificado com a documentação do programa de parceiros do Magalu.
        removerParametros(urlObj, /^(partner_id|promoter_id)$/i);
        urlObj.searchParams.set("partner_id", TAGS_AFILIADOS.magalu);
    }
    return { loja: "MAGAZINE LUIZA", status: "ok", linkFinal: urlObj.toString() };
}

/* ============================================================
 * CONVERSOR PRINCIPAL
 * ============================================================
 * Sempre devolve { loja, status, linkFinal, ... } onde status é:
 *   "ok"               → convertido para o seu link de afiliado
 *   "desconhecido"     → domínio que o programa não conhece; linkFinal = link ORIGINAL, intacto
 *   "falha"            → loja conhecida, mas não deu para converter com segurança (linkFinal = null)
 *   "sem_configuracao" → falta variável no .env para essa loja (linkFinal = null)
 * ============================================================ */

async function converterParaLinkAfiliado(urlInput) {
    try {
        const { urlFinal: urlExpandida, cadeia } = await expandirUrlCurta(urlInput);

        let urlObj;
        try {
            urlObj = new URL(urlExpandida);
        } catch {
            return { loja: "DESCONHECIDA", status: "desconhecido", linkFinal: urlInput, urlExpandida, dominio: "(url inválida)" };
        }
        const host = urlObj.hostname.toLowerCase();

        // Parou num encurtador de loja conhecida: a expansão falhou. Não publica link de terceiros.
        if (ehEncurtadorConhecido(host)) {
            console.log(`> Não consegui expandir ${urlInput} (parou em ${host}). Link descartado.`);
            return { loja: "FALHA NA EXPANSÃO", status: "falha", linkFinal: null };
        }

        if (ehHostAmazonLoja(host)) return await converterAmazon(urlObj, urlExpandida, cadeia);
        if (ehHostMLLoja(host)) return await converterMercadoLivre(urlObj, urlExpandida, cadeia, urlInput);
        if (ehHostKabum(host)) return converterKabum(urlObj);
        if (ehHostShopeeLoja(host)) return converterShopee(urlObj);
        if (ehHostMagalu(host)) return converterMagalu(urlObj, host);

        // Qualquer outro domínio: devolve o link ORIGINAL (o que o remetente postou), sem mexer,
        // marcado como "desconhecido". O link expandido fica só como informação.
        return { loja: "DESCONHECIDA", status: "desconhecido", linkFinal: urlInput, urlExpandida, dominio: host };

    } catch (e) {
        console.log(`> Erro ao converter ${urlInput}: ${e.message}`);
        return { loja: "ERRO", status: "falha", linkFinal: null, motivo: e.message };
    }
}

/* ============================================================
 * TELEGRAM
 * ============================================================ */

/** Extrai links do texto e também de botões/entidades ocultas na mensagem do Telegram */
function extrairLinksDaMensagem(message) {
    const texto = message.message || message.text || "";
    let links = [];

    const linksTexto = texto.match(/https?:\/\/[^\s<>()"]+[^\s<>()".,;:!?]/g);
    if (linksTexto) links.push(...linksTexto);

    if (message.entities) {
        for (const entity of message.entities) {
            if (entity.className === "MessageEntityUrl" && entity.offset !== undefined && entity.length !== undefined) {
                const urlExtraida = texto.substr(entity.offset, entity.length);
                if (urlExtraida.startsWith("http")) links.push(urlExtraida);
            }
            if (entity.className === "MessageEntityTextUrl" && entity.url) {
                links.push(entity.url);
            }
        }
    }

    return [...new Set(links)];
}

/** Valida se a mensagem possui características reais de uma oferta */
function validarSeEhOferta(texto, temMidia, temLinks) {
    if (!texto) return false;
    if (!temLinks) return false;

    const textoLower = texto.toLowerCase();
    const palavrasChave = ["r$", "por", "de:", "por:", "frete", "desconto", "cupom", "off", "oferta", "promoção", "aproveite", "pix"];
    const temTermoDeOferta = palavrasChave.some(termo => textoLower.includes(termo));

    return temTermoDeOferta || temMidia;
}

/* ============================================================
 * ANTI-DUPLICAÇÃO
 * ============================================================
 * Como você monitora vários grupos, a mesma oferta costuma aparecer em mais de um.
 * Cada oferta ganha uma "chave" (os links finais convertidos; ou um hash do texto, se não houver
 * link convertido). Se TODAS as chaves já foram enviadas nas últimas DEDUP_HORAS horas, ela é ignorada.
 * O histórico fica em ofertas_enviadas.json, então sobrevive a reinícios.
 * ============================================================ */

const arquivoEnviadas = path.join(__dirname, "ofertas_enviadas.json");
const ofertasEnviadas = new Map(); // chave -> timestamp (ms)

function carregarEnviadas() {
    try {
        const dados = JSON.parse(fs.readFileSync(arquivoEnviadas, "utf-8"));
        for (const [k, t] of Object.entries(dados)) ofertasEnviadas.set(k, t);
    } catch { }
}

function podarEnviadas() {
    const limite = Date.now() - DEDUP_HORAS * 3600 * 1000;
    for (const [k, t] of ofertasEnviadas) if (t < limite) ofertasEnviadas.delete(k);
}

function salvarEnviadas() {
    try { fs.writeFileSync(arquivoEnviadas, JSON.stringify(Object.fromEntries(ofertasEnviadas))); } catch { }
}

function chavesDaOferta(conversoes, texto) {
    const chaves = conversoes
        .filter(c => c.status === "ok" && c.linkFinal)
        .map(c => c.linkFinal.split("#")[0]);
    if (chaves.length > 0) return [...new Set(chaves)];
    const normalizado = texto.toLowerCase().replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
    return ["txt:" + crypto.createHash("sha1").update(normalizado).digest("hex")];
}

/** Verifica e já reserva as chaves (síncrono: sem corrida entre duas mensagens simultâneas) */
function reservarOferta(chaves) {
    if (DEDUP_HORAS <= 0) return true;
    podarEnviadas();
    if (chaves.every(k => ofertasEnviadas.has(k))) return false;
    const agora = Date.now();
    chaves.forEach(k => ofertasEnviadas.set(k, agora));
    salvarEnviadas();
    return true;
}

function liberarOferta(chaves) {
    if (DEDUP_HORAS <= 0) return;
    chaves.forEach(k => ofertasEnviadas.delete(k));
    salvarEnviadas();
}

/* ============================================================
 * ENVIO PARA OS GRUPOS DE DESTINO
 * ============================================================ */

const escaparHtml = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escaparAtributo = (t) => t.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

const LIMITE_LEGENDA = 1024; // limite de legenda de foto no Telegram (contas comuns)
const pausa = (ms) => new Promise(r => setTimeout(r, ms));

let dialogosCache = null;
async function carregarDialogos(client) {
    if (dialogosCache) return dialogosCache;
    try {
        dialogosCache = await client.getDialogs({ limit: 500 });
    } catch (e) {
        console.log(`> Falha ao carregar a lista de conversas: ${e.message}`);
        dialogosCache = [];
    }
    return dialogosCache;
}

const peersResolvidos = new Map();
/** Converte o ID do .env em um destino válido (o Telegram exige conhecer o grupo antes de enviar) */
async function resolverDestino(client, destinoId) {
    if (peersResolvidos.has(destinoId)) return peersResolvidos.get(destinoId);
    const bruto = /^-?\d+$/.test(destinoId) ? Number(destinoId) : destinoId;
    let peer;
    try {
        peer = await client.getInputEntity(bruto);
    } catch {
        await carregarDialogos(client);
        peer = await client.getInputEntity(bruto); // se falhar aqui, o erro sobe e é logado por destino
    }
    peersResolvidos.set(destinoId, peer);
    return peer;
}

/** Confere, na inicialização, se os IDs do .env são grupos que a sua conta enxerga */
async function verificarGrupos(client) {
    const dialogos = await carregarDialogos(client);
    const titulos = new Map(dialogos.map(d => [String(d.id), d.title || d.name || "(sem nome)"]));
    const checar = (rotulo, ids) => {
        for (const id of ids) {
            const t = titulos.get(id);
            console.log(t ? `   ✅ ${rotulo} ${id} → ${t}` : `   ❌ ${rotulo} ${id} → NÃO ENCONTRADO (ID errado ou a conta não é membro)`);
        }
    };
    checar("monitorado", gruposPermitidos);
    checar("destino   ", gruposRepost);
    for (const id of gruposRepost) {
        if (gruposPermitidos.includes(id)) {
            console.log(`   ⚠ ${id} está em GRUPOS_MONITORADOS e em GRUPOS_REPOST ao mesmo tempo; o destino será ignorado como origem.`);
        }
    }
}

/**
 * Posta a oferta no grupo de destino (foto + legenda quando couber; senão foto e texto separados).
 * conteudo = { texto, parseMode, tamanhoVisivel, textoPlano }
 *   - com apelido: texto é HTML (links escondidos atrás do apelido) e parseMode = "html"
 *   - se o Telegram recusar o HTML, tenta de novo com o texto plano (links explícitos)
 */
async function enviarConteudo(client, peer, conteudo, caminhoArquivo, usarHtml) {
    const texto = usarHtml ? conteudo.texto : conteudo.textoPlano;
    const tamanho = usarHtml ? conteudo.tamanhoVisivel : conteudo.textoPlano.length;
    const opcoes = usarHtml ? { parseMode: conteudo.parseMode } : {};
    const temArquivo = caminhoArquivo && fs.existsSync(caminhoArquivo);

    if (temArquivo) {
        if (tamanho <= LIMITE_LEGENDA) {
            await client.sendFile(peer, { file: caminhoArquivo, caption: texto, ...opcoes });
        } else {
            await client.sendFile(peer, { file: caminhoArquivo });
            await client.sendMessage(peer, { message: texto, ...opcoes });
        }
    } else {
        await client.sendMessage(peer, { message: texto, ...opcoes });
    }
}

async function repassarOferta(client, destinoId, conteudo, caminhoArquivo) {
    const peer = await resolverDestino(client, destinoId);
    const usarHtml = Boolean(conteudo.parseMode);
    try {
        await enviarConteudo(client, peer, conteudo, caminhoArquivo, usarHtml);
    } catch (err) {
        if (!usarHtml) throw err;
        console.log(`> Envio com links clicáveis falhou (${err.message}); tentando com texto plano.`);
        await enviarConteudo(client, peer, conteudo, caminhoArquivo, false);
    }
}

/* ============================================================
 * PROCESSAMENTO DE CADA MENSAGEM
 * ============================================================ */

const ICONE_STATUS = { ok: "✅", desconhecido: "❔", falha: "⛔", sem_configuracao: "⚙️" };

async function salvarOfertaNoSupabase({ chatId, textoProcessado, conversoes, caminhoArquivo }) {
    if (!supabase) return;

    try {
        let imagemUrl = null;

        // 1. Faz upload da imagem se ela foi baixada com sucesso
        if (caminhoArquivo && fs.existsSync(caminhoArquivo)) {
            const buffer = fs.readFileSync(caminhoArquivo);
            const nomeArquivo = `${Date.now()}_${path.basename(caminhoArquivo)}`;

            const { error: uploadError } = await supabase.storage
                .from(SUPABASE_BUCKET)
                .upload(nomeArquivo, buffer, {
                    contentType: "image/jpeg",
                    upsert: false
                });

            if (uploadError) {
                console.log(`> Erro ao subir imagem no Supabase: ${uploadError.message}`);
            } else {
                const { data: pubData } = supabase.storage
                    .from(SUPABASE_BUCKET)
                    .getPublicUrl(nomeArquivo);
                imagemUrl = pubData.publicUrl;
            }
        }

        // Pega os dados da principal loja/link convertido da oferta
        const principal = conversoes.find(c => c.status === "ok") || conversoes[0] || {};

        // 2. Insere o registro na tabela
        const { error: dbError } = await supabase
            .from(SUPABASE_TABELA)
            .insert([{
                grupo_id: chatId,
                descricao: textoProcessado,
                loja: principal.loja || null,
                link_original: principal.linkOriginal || null,
                link_final: principal.linkFinal || null,
                status: principal.status || "ok",
                imagem_url: imagemUrl,
                ativo: true
            }]);

        if (dbError) {
            console.log(`> Erro ao salvar oferta no Supabase: ${dbError.message}`);
        } else {
            console.log(`☁️ Oferta salva no Supabase (${SUPABASE_TABELA})!`);
        }
    } catch (err) {
        console.log(`> Falha inesperada na integração Supabase: ${err.message}`);
    }
}



async function processarMensagem(client, message) {
    if (!message) return;

    const chatId = message.chatId ? message.chatId.toString() : null;
    const textoMensagem = message.text || message.message || "";
    const temFoto = Boolean(message.media && message.media.photo);

    const ignorar = (motivo) => {
        if (DEBUG_EVENTOS) console.log(`🔇 [${chatId}] ignorada: ${motivo}`);
    };
    if (DEBUG_EVENTOS) {
        console.log(`📨 [${chatId}] ${message.out ? "(enviada por você) " : ""}${temFoto ? "[foto] " : ""}"${textoMensagem.slice(0, 70).replace(/\n/g, " ")}"`);
    }

    // Mensagens enviadas pela própria conta em grupos monitorados SÃO processadas (útil para testar).
    // O loop é evitado porque o grupo de destino nunca é tratado como origem (abaixo).
    if (gruposPermitidos.length > 0 && !gruposPermitidos.includes(chatId)) return ignorar("grupo não está em GRUPOS_MONITORADOS");
    if (gruposRepost.includes(chatId)) return ignorar("é um grupo de destino (GRUPOS_REPOST)");

    const linksEncontrados = extrairLinksDaMensagem(message);
    const temLinks = linksEncontrados.length > 0;

    if (!temLinks) return ignorar("sem link na mensagem");
    if (!validarSeEhOferta(textoMensagem, temFoto, temLinks)) {
        return ignorar("não parece oferta (precisa de texto com palavra como R$, oferta, cupom, frete, pix... ou de uma foto)");
    }

    console.log(`\n========================================`);
    console.log(`🎯 [OFERTA VÁLIDA CAPTURADA] - Grupo ID: ${chatId}`);
    console.log(`========================================`);

    // textoProcessado     → versão com os links explícitos (logs, dedup, fallback)
    // textoComMarcadores  → versão em que cada link convertido vira um marcador, trocado depois pelo apelido clicável
    let textoProcessado = textoMensagem;
    let textoComMarcadores = textoMensagem;
    const marcadores = []; // { token, url }
    const conversoes = [];
    const novoMarcador = (url) => {
        const token = `\uE000${marcadores.length}\uE001`;
        marcadores.push({ token, url });
        return token;
    };

    for (const linkOriginal of linksEncontrados) {
        const info = await converterParaLinkAfiliado(linkOriginal);
        conversoes.push({ linkOriginal, ...info });

        // --- Link de domínio desconhecido ---
        if (info.status === "desconhecido") {
            registrarDesconhecido({ linkOriginal, ...info }, { chatId });

            if (MODO_DESCONHECIDOS === "descartar_oferta") {
                console.log(`⛔ Oferta descartada: link desconhecido (${info.dominio}) e LINKS_DESCONHECIDOS=descartar_oferta`);
                return;
            }
            if (MODO_DESCONHECIDOS === "remover") {
                textoProcessado = textoProcessado.split(linkOriginal).join("");
                textoComMarcadores = textoComMarcadores.split(linkOriginal).join("");
                continue;
            }
            // manter: o link segue como veio. Se era um link "escondido" (botão/texto com link), anexa no fim.
            if (!textoProcessado.includes(linkOriginal)) {
                textoProcessado += `\n\n🔗 ${linkOriginal}`;
                textoComMarcadores += `\n\n🔗 ${linkOriginal}`;
            }
            continue;
        }

        // --- Loja conhecida, mas sem conversão possível ---
        if (info.status !== "ok" || !info.linkFinal) {
            console.log(`⛔ Oferta descartada: não consegui converter ${linkOriginal} (${info.loja} / ${info.status})`);
            return;
        }

        // --- Convertido ---
        const marcador = novoMarcador(info.linkFinal);
        if (textoProcessado.includes(linkOriginal)) {
            textoProcessado = textoProcessado.split(linkOriginal).join(info.linkFinal);
            textoComMarcadores = textoComMarcadores.split(linkOriginal).join(marcador);
        } else {
            // Link que estava "escondido" na mensagem original (botão ou texto com hiperlink)
            textoProcessado += `\n\n🔗 Compre aqui: ${info.linkFinal}`;
            textoComMarcadores += LINK_APELIDO ? `\n\n🛒 ${marcador}` : `\n\n🔗 Compre aqui: ${marcador}`;
        }
    }

    const limparEspacos = (t) => t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    textoProcessado = limparEspacos(textoProcessado);
    textoComMarcadores = limparEspacos(textoComMarcadores);

    // Conteúdo final a enviar
    let conteudo;
    if (LINK_APELIDO && marcadores.length > 0) {
        let html = escaparHtml(textoComMarcadores);
        let visivel = textoComMarcadores;
        for (const { token, url } of marcadores) {
            html = html.split(token).join(`<a href="${escaparAtributo(url)}">${escaparHtml(LINK_APELIDO)}</a>`);
            visivel = visivel.split(token).join(LINK_APELIDO);
        }
        conteudo = { texto: html, parseMode: "html", tamanhoVisivel: visivel.length, textoPlano: textoProcessado };
    } else {
        conteudo = { texto: textoProcessado, parseMode: undefined, tamanhoVisivel: textoProcessado.length, textoPlano: textoProcessado };
    }

    console.log(`Descrição Atualizada:\n${textoProcessado}`);
    for (const c of conversoes) {
        console.log(`----------------------------------------`);
        console.log(` Status:            ${ICONE_STATUS[c.status] || ""} ${c.status}`);
        console.log(` Loja Identificada: ${c.loja}${c.dominio ? ` (${c.dominio})` : ""}`);
        console.log(` Link Original:     ${c.linkOriginal}`);
        console.log(` Link Final:        ${c.linkFinal}`);
    }

    // Anti-duplicação: a mesma oferta vinda de outro grupo não é repostada nem duplicada no banco
    const chaves = chavesDaOferta(conversoes, textoProcessado);
    if (!reservarOferta(chaves)) {
        console.log(`♻️ Oferta duplicada (já enviada nas últimas ${DEDUP_HORAS}h). Ignorada.`);
        console.log(`========================================\n`);
        return;
    }

    let caminhoArquivo = "";
    if (temFoto && !DRY_RUN) {
        try {
            caminhoArquivo = path.join(downloadDir, `oferta_${message.id}_${Date.now()}.jpg`);
            await client.downloadMedia(message, { outputFile: caminhoArquivo });
            console.log(`🖼️ Imagem guardada em: ${caminhoArquivo}`);
        } catch (err) {
            console.log("> Erro ao descarregar a imagem:", err.message);
            caminhoArquivo = "";
        }
    }

    // Envia para os grupos de destino (se houver)
    const destinos = gruposRepost.filter(id => id !== chatId);
    let enviados = 0;

    if (!DRY_RUN && destinos.length > 0) {
        for (let i = 0; i < destinos.length; i++) {
            const destinoId = destinos[i];
            try {
                await repassarOferta(client, destinoId, conteudo, caminhoArquivo);
                enviados++;
                console.log(`📤 Oferta repostada no grupo ${destinoId}`);
            } catch (err) {
                console.log(`> Erro ao repassar para ${destinoId}: ${err.message}`);
            }
            if (i < destinos.length - 1) await pausa(ATRASO_ENVIO_MS);
        }
    }

    // Salva no Supabase (aproveitando o arquivo antes de apagar)
    if (!DRY_RUN) {
        await salvarOfertaNoSupabase({
            chatId,
            textoProcessado,
            conversoes,
            caminhoArquivo
        });
    }

    // Só libera a chave anti-duplicação se havia destinos configurados e todos falharam
    if (!DRY_RUN && destinos.length > 0 && enviados === 0) liberarOferta(chaves);

    if (caminhoArquivo) {
        try { fs.unlinkSync(caminhoArquivo); } catch { }
    }

    console.log(`========================================\n`);

}

async function iniciarProjeto() {
    console.log("A inicializar o cliente do Telegram...");

    const servidorHttp = http.createServer((req, res) => {
        if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("ok");
            return;
        }
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("bot ativo");
    });

    await new Promise((resolve) => servidorHttp.listen(PORTA, resolve));
    console.log(`🌐 Servidor HTTP ouvindo na porta ${PORTA}`);

    const client = new TelegramClient(stringSession, api_id, api_hash, {
        connectionRetries: 15,
        useWSS: false,
        dcId: 2,
        primaryDc: { id: 2, ip: "149.154.167.50", port: 443 }
    });

    await client.start({
        phoneNumber: async () => await input.text("Digite o seu número de telefone (ex: +55...): "),
        password: async () => await input.text("Digite sua senha de verificação em duas etapas (se houver): "),
        phoneCode: async () => await input.text("Digite o código que recebeu no Telegram: "),
        onError: (err) => console.log("Erro no login:", err),
    });

    console.log("Conectado e autenticado com sucesso!");
    //console.log("TELEGRAM_SESSION=", client.session.save());
    carregarEnviadas();

    console.log("Conferindo grupos configurados:");
    await verificarGrupos(client);

    console.log(`Links desconhecidos: modo "${MODO_DESCONHECIDOS}" (registrados em desconhecidos.jsonl)`);
    console.log(`Links no texto: ${LINK_APELIDO ? `apelido clicável "${LINK_APELIDO}"` : "link completo visível"}`);
    console.log(`Depuração de eventos: ${DEBUG_EVENTOS ? "LIGADA" : "desligada (DEBUG_EVENTOS=true para ligar)"}`);
    console.log(`Anti-duplicação: ${DEDUP_HORAS > 0 ? `${DEDUP_HORAS}h` : "desligada"}${DRY_RUN ? " | ⚠ DRY_RUN LIGADO: nada será enviado" : ""}`);
    if (gruposRepost.length === 0) {
        console.log("⚠ GRUPOS_REPOST está vazio: as ofertas serão apenas exibidas no console.");
    }

    client.addEventHandler(async (event) => {
        try {
            await processarMensagem(client, event.message);
        } catch (err) {
            console.log(`> Erro inesperado ao processar mensagem: ${err.message}`);
        }
    }, new NewMessage({}));

    console.log("Monitorando... Pressione Ctrl+C para parar.");
}

/* ============================================================
 * ENTRADA
 * ============================================================
 * Modo de teste: node index.js --testar <link1> <link2> ...
 * ============================================================ */
const idxTeste = process.argv.indexOf("--testar");
if (idxTeste > -1) {
    (async () => {
        console.log(`Node ${process.version} | fetch disponível: ${typeof fetch === "function"}`);
        console.log(`Links desconhecidos: modo "${MODO_DESCONHECIDOS}" | KaBuM: formato "${KABUM_FORMATO}"`);
        for (const link of process.argv.slice(idxTeste + 1)) {
            console.log(`\n🔗 ${link}`);
            const r = await converterParaLinkAfiliado(link);
            console.log(`   ${ICONE_STATUS[r.status] || ""} status: ${r.status}`);
            console.log(`   🛒 ${r.loja}${r.dominio ? ` (${r.dominio})` : ""}`);
            console.log(`   💎 ${r.linkFinal}`);
            if (r.status === "desconhecido" && r.urlExpandida && r.urlExpandida !== link) {
                console.log(`   ↳ expandido para: ${r.urlExpandida}`);
            }
        }
    })();
} else if (require.main === module) {
    iniciarProjeto();
}

module.exports = { processarMensagem, converterParaLinkAfiliado, chavesDaOferta };