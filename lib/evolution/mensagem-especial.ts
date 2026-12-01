/**
 * Mensagens do WhatsApp que não são texto nem mídia comum.
 *
 * Tudo o que o CRM não reconhecia era gravado como "unknown" e aparecia na
 * conversa como um "Documento" que não abria -- para a vendedora, a mensagem
 * simplesmente não tinha chegado. Os casos reais (30 dias, três lojas):
 * edição de mensagem, aviso de álbum, localização, foto de dentro de álbum,
 * mensagem de conversa temporária, resposta de botão/lista e pedido do catálogo.
 */
import { formatarMoeda } from "@/lib/format/moeda";

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
}

function texto(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Número que o Baileys pode mandar como number, string ou Long `{ low, high }`. */
function numero(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() && !Number.isNaN(Number(v))) return Number(v);
  const o = obj(v);
  if (o && "low" in o) return ((o.high as number) ?? 0) * 4294967296 + (((o.low as number) ?? 0) >>> 0);
  return null;
}

/**
 * A mensagem de verdade vem dentro de `<envoltório>.message`. Conversa com
 * mensagens temporárias, visualização única, documento com legenda, cada foto
 * de um álbum e figurinha animada chegam assim.
 */
const ENVOLTORIOS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "associatedChildMessage",
  "lottieStickerMessage",
] as const;

/**
 * A Evolution só abre os quatro primeiros sozinha na hora de baixar a mídia
 * (lista `MessageSubtype` dela). Para os outros, o CRM precisa mandar a
 * mensagem já aberta, senão a foto do álbum fica sem arquivo.
 */
const ENVOLTORIOS_QUE_A_EVOLUTION_ABRE = new Set<string>([
  "ephemeralMessage",
  "documentWithCaptionMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
]);

export function desembrulhar<T>(msg: T | null | undefined): {
  mensagem: T | null;
  evolutionAbreSozinha: boolean;
} {
  let atual = obj(msg);
  let evolutionAbreSozinha = true;
  // Pode haver envoltório dentro de envoltório (ex.: temporária + visualização única).
  for (let i = 0; i < 4 && atual; i++) {
    const chave = ENVOLTORIOS.find((k) => obj(obj(atual?.[k])?.message));
    if (!chave) break;
    if (!ENVOLTORIOS_QUE_A_EVOLUTION_ABRE.has(chave)) evolutionAbreSozinha = false;
    atual = obj(obj(atual[chave])?.message);
  }
  return { mensagem: (atual as T | null) ?? null, evolutionAbreSozinha };
}

/**
 * O aviso "fulano mandou um álbum" chega antes das fotos, que vêm uma a uma.
 * Ele não tem conteúdo próprio: gravá-lo só criava um balão vazio.
 */
export function ehAvisoDeAlbum(msg: unknown): boolean {
  const m = obj(msg);
  if (!m?.albumMessage) return false;
  return Object.keys(m).every((k) => k === "albumMessage" || k === "messageContextInfo");
}

/**
 * Edição feita no celular. O WhatsApp manda o texto novo cifrado com uma chave
 * que a Evolution não repassa, então não dá para ler o que mudou. Devolve o id
 * da mensagem que foi editada, para o CRM ligar o aviso a ela.
 */
export function idDaMensagemEditada(msg: unknown): string | null {
  const enc = obj(obj(msg)?.secretEncryptedMessage);
  if (!enc) return null;
  const tipo = enc.secretEncType;
  if (tipo !== 2 && tipo !== "MESSAGE_EDIT") return null;
  return texto(obj(enc.targetMessageKey)?.id);
}

function linkDoMapa(lat: number | null, lng: number | null): string | null {
  if (lat == null || lng == null || (lat === 0 && lng === 0)) return null;
  return `https://maps.google.com/?q=${lat},${lng}`;
}

function juntar(...partes: Array<string | null | undefined>): string {
  return partes.filter((p): p is string => !!p).join("\n");
}

function valorEmReais(milesimos: unknown, moeda: unknown): string | null {
  const v = numero(milesimos);
  if (v == null || v <= 0) return null;
  const reais = v / 1000;
  return moeda && moeda !== "BRL" ? `${String(moeda)} ${reais.toFixed(2)}` : formatarMoeda(reais);
}

/**
 * Converte o que dá para mostrar como texto. Devolve null para o que não
 * reconhece -- aí o CRM segue gravando como "unknown".
 */
export function descreverMensagemEspecial(
  msg: unknown
): { type: "location" | "text"; content: string } | null {
  const m = obj(msg);
  if (!m) return null;

  const loc = obj(m.locationMessage);
  if (loc) {
    const link = linkDoMapa(numero(loc.degreesLatitude), numero(loc.degreesLongitude));
    return {
      type: "location",
      content: juntar(
        `📍 ${texto(loc.name) ?? "Localização"}`,
        texto(loc.address),
        texto(loc.comment),
        link ?? texto(loc.url)
      ),
    };
  }

  const aoVivo = obj(m.liveLocationMessage);
  if (aoVivo) {
    return {
      type: "location",
      content: juntar(
        "📍 Localização em tempo real",
        texto(aoVivo.caption),
        linkDoMapa(numero(aoVivo.degreesLatitude), numero(aoVivo.degreesLongitude))
      ),
    };
  }

  const edicao = obj(m.secretEncryptedMessage);
  if (edicao) {
    if (idDaMensagemEditada(m)) {
      return { type: "text", content: "✏️ Editou esta mensagem. O texto novo só aparece no celular." };
    }
    return null;
  }

  const pedido = obj(m.orderMessage);
  if (pedido) {
    const itens = numero(pedido.itemCount);
    const total = valorEmReais(pedido.totalAmount1000, pedido.totalCurrencyCode);
    return {
      type: "text",
      content: juntar(
        `🛒 Pedido pelo catálogo${itens ? `: ${itens} ${itens === 1 ? "item" : "itens"}` : ""}`,
        texto(pedido.orderTitle),
        total ? `Total: ${total}` : null,
        texto(pedido.message)
      ),
    };
  }

  const produto = obj(m.productMessage);
  if (produto) {
    const p = obj(produto.product);
    const preco = valorEmReais(p?.priceAmount1000, p?.currencyCode);
    return {
      type: "text",
      content: juntar(
        `🛍️ Produto do catálogo: ${texto(p?.title) ?? "sem nome"}${preco ? ` (${preco})` : ""}`,
        texto(produto.body),
        texto(p?.url)
      ),
    };
  }

  // Resposta do cliente a botões, listas e modelos.
  const botao = obj(m.buttonsResponseMessage);
  if (botao) {
    const escolha = texto(botao.selectedDisplayText) ?? texto(botao.selectedButtonId);
    if (escolha) return { type: "text", content: escolha };
  }
  const botaoModelo = obj(m.templateButtonReplyMessage);
  if (botaoModelo) {
    const escolha = texto(botaoModelo.selectedDisplayText) ?? texto(botaoModelo.selectedId);
    if (escolha) return { type: "text", content: escolha };
  }
  const lista = obj(m.listResponseMessage);
  if (lista) {
    const escolha = texto(lista.title) ?? texto(obj(lista.singleSelectReply)?.selectedRowId);
    if (escolha) return { type: "text", content: juntar(escolha, texto(lista.description)) };
  }
  const interativa = obj(m.interactiveResponseMessage);
  if (interativa) {
    const escolha = texto(obj(interativa.body)?.text);
    if (escolha) return { type: "text", content: escolha };
  }

  // Mensagens com botões, listas e modelos (normalmente de empresas).
  const comBotoes = obj(m.buttonsMessage);
  if (comBotoes) {
    const t = juntar(texto(comBotoes.contentText), texto(comBotoes.footerText));
    if (t) return { type: "text", content: t };
  }
  const comLista = obj(m.listMessage);
  if (comLista) {
    const t = juntar(texto(comLista.title), texto(comLista.description), texto(comLista.footerText));
    if (t) return { type: "text", content: t };
  }
  const modelo = obj(m.templateMessage);
  if (modelo) {
    const h = obj(modelo.hydratedTemplate) ?? obj(modelo.hydratedFourRowTemplate);
    const t = juntar(
      texto(h?.hydratedTitleText),
      texto(h?.hydratedContentText),
      texto(h?.hydratedFooterText)
    );
    if (t) return { type: "text", content: t };
  }
  const interativo = obj(m.interactiveMessage);
  if (interativo) {
    const t = juntar(
      texto(obj(interativo.header)?.title),
      texto(obj(interativo.body)?.text),
      texto(obj(interativo.footer)?.text)
    );
    if (t) return { type: "text", content: t };
  }

  const enquete =
    obj(m.pollCreationMessage) ?? obj(m.pollCreationMessageV2) ?? obj(m.pollCreationMessageV3);
  if (enquete) {
    const opcoes = Array.isArray(enquete.options)
      ? enquete.options.map((o) => texto(obj(o)?.optionName)).filter(Boolean)
      : [];
    return {
      type: "text",
      content: juntar(`📊 Enquete: ${texto(enquete.name) ?? ""}`, ...opcoes.map((o) => `• ${o}`)),
    };
  }
  if (obj(m.pollUpdateMessage)) {
    return { type: "text", content: "📊 Votou numa enquete. O voto só aparece no celular." };
  }

  return null;
}
