/**
 * Wrapper minimalista da Evolution API v2.3.7.
 * Toda chamada usa header `apikey`. Sempre server-side.
 */
import type {
  EvolutionInstance,
  EvolutionConnectionStateResponse,
  EvolutionQrResponse,
  EvolutionWebhookConfig,
  EvolutionSendTextResponse,
  EvolutionSendMediaPayload,
  EvolutionSendMediaResponse,
  EvolutionMediaType,
} from "./types";

/**
 * Converte JID do WhatsApp pro formato aceito pelo endpoint /message/sendText.
 * - Individuais: "5534...@s.whatsapp.net" → "5534..."
 * - Grupos: "abc-123@g.us" → mantém igual
 */
function jidToNumber(jid: string): string {
  if (jid.endsWith("@g.us")) return jid;
  return jid.replace(/@s\.whatsapp\.net$/, "").replace(/@c\.us$/, "");
}

/** Procura a explicação do erro nos formatos que a Evolution usa. */
function extrairMensagem(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const obj = body as Record<string, unknown>;
  const candidatos: unknown[] = [obj.message];
  const resposta = obj.response;
  if (resposta && typeof resposta === "object") {
    candidatos.push((resposta as Record<string, unknown>).message);
  }
  candidatos.push(obj.error);

  for (const c of candidatos) {
    if (typeof c === "string" && c.trim()) return c;
    if (Array.isArray(c) && c.length) return c.map(String).join("; ");
  }
  return null;
}

export class EvolutionError extends Error {
  constructor(
    message: string,
    public status: number,
    public body?: unknown
  ) {
    super(message);
    this.name = "EvolutionError";
  }
}

function getConfig() {
  const baseUrl = process.env.EVOLUTION_API_URL;
  const apiKey = process.env.EVOLUTION_API_KEY;
  const instanceName = process.env.EVOLUTION_INSTANCE_NAME;
  if (!baseUrl || !apiKey || !instanceName) {
    throw new EvolutionError(
      "EVOLUTION_API_URL, EVOLUTION_API_KEY e EVOLUTION_INSTANCE_NAME devem estar definidos no .env.local",
      500
    );
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey, instanceName };
}

/**
 * Teto de espera por uma resposta da Evolution.
 *
 * Sem isso a chamada podia ficar pendurada para sempre: a ação do servidor
 * nunca terminava, o atendente via o botão girando sem fim e, quando o proxy
 * enfim cortava a conexão, a falha chegava como erro genérico.
 *
 * Generoso de propósito. Enviar vídeo faz a Evolution baixar o arquivo,
 * converter com ffmpeg e subir para o WhatsApp -- numa máquina de um núcleo
 * isso leva tempo. Cortar cedo seria pior que esperar: a mensagem iria ao
 * cliente mesmo assim e o CRM registraria falha, levando a um reenvio duplicado.
 */
const TEMPO_LIMITE_MS = 90_000;

async function evoFetch<T>(
  path: string,
  init?: RequestInit & { searchParams?: Record<string, string> }
): Promise<T> {
  const { baseUrl, apiKey } = getConfig();
  const url = new URL(`${baseUrl}${path}`);
  if (init?.searchParams) {
    for (const [k, v] of Object.entries(init.searchParams)) {
      url.searchParams.set(k, v);
    }
  }

  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        apikey: apiKey,
        ...(init?.headers ?? {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
    });
  } catch (e) {
    const nome = e instanceof Error ? e.name : "";
    if (nome === "TimeoutError" || nome === "AbortError") {
      throw new EvolutionError(
        "O WhatsApp demorou demais para responder. Confira no celular se a mensagem saiu antes de enviar de novo.",
        504
      );
    }
    throw new EvolutionError(
      `Não foi possível falar com o WhatsApp: ${e instanceof Error ? e.message : String(e)}`,
      502
    );
  }

  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* não-JSON → mantém texto */
  }

  if (!res.ok) {
    // A Evolution devolve o motivo em lugares diferentes conforme o erro: às
    // vezes em `message`, às vezes aninhado em `response.message` (e aí como
    // lista). Sem olhar os dois, sobrava só o `statusText` — "Bad Request" —
    // que não diz nada a quem está atendendo.
    const msg = extrairMensagem(body) ?? res.statusText;
    throw new EvolutionError(`Evolution API ${res.status}: ${msg}`, res.status, body);
  }
  return body as T;
}

/**
 * Cliente da Evolution amarrado a UMA instância (= uma loja).
 *
 * O CRM agora atende mais de uma empresa, cada uma com seu próprio WhatsApp.
 * `evolution` segue apontando para a instância do .env (compatibilidade), e
 * `evolutionFor(nome)` devolve o mesmo conjunto de operações para a loja certa.
 */
function makeEvolution(instanceOverride?: string) {
  const resolveInstance = () => instanceOverride ?? getConfig().instanceName;
  return {
  /**
   * Retorna a instância com nome configurado, ou null se a Evolution não a tiver.
   */
  async fetchInstance(): Promise<EvolutionInstance | null> {
    const instanceName = resolveInstance();
    const data = await evoFetch<EvolutionInstance[]>("/instance/fetchInstances", {
      method: "GET",
      searchParams: { instanceName },
    });
    return data?.[0] ?? null;
  },

  async connectionState(): Promise<EvolutionConnectionStateResponse> {
    const instanceName = resolveInstance();
    return evoFetch(`/instance/connectionState/${instanceName}`, { method: "GET" });
  },

  /**
   * Tenta conectar a instância. Se desconectada, retorna QR Code (base64).
   * Se já conectada, retorna estado.
   */
  async connect(): Promise<EvolutionQrResponse> {
    const instanceName = resolveInstance();
    return evoFetch(`/instance/connect/${instanceName}`, { method: "GET" });
  },

  async logout(): Promise<{ status: string }> {
    const instanceName = resolveInstance();
    return evoFetch(`/instance/logout/${instanceName}`, { method: "DELETE" });
  },

  async setWebhook(config: EvolutionWebhookConfig): Promise<unknown> {
    const instanceName = resolveInstance();
    // Evolution v2.3.7 espera `base64` e `byEvents` no SET (não `webhookBase64`/`webhookByEvents`).
    return evoFetch(`/webhook/set/${instanceName}`, {
      method: "POST",
      body: JSON.stringify({
        webhook: {
          enabled: config.enabled,
          url: config.url,
          byEvents: config.webhookByEvents ?? false,
          base64: config.webhookBase64 ?? false,
          events: config.events,
        },
      }),
    });
  },

  /**
   * Envia mensagem de texto pra um JID (individual ou grupo).
   * Opcionalmente cita outra mensagem (reply quoted).
   */
  async sendText(
    remoteJid: string,
    text: string,
    quoted?: {
      id: string;
      remoteJid: string;
      fromMe: boolean;
      content: string;
    },
    /** `delay`: ms mostrando "digitando…" antes de a mensagem sair. */
    opcoes?: { delay?: number }
  ): Promise<EvolutionSendTextResponse> {
    const instanceName = resolveInstance();
    const body: Record<string, unknown> = {
      number: jidToNumber(remoteJid),
      text,
    };
    if (opcoes?.delay) body.delay = Math.round(opcoes.delay);
    if (quoted) {
      body.quoted = {
        key: {
          id: quoted.id,
          remoteJid: quoted.remoteJid,
          fromMe: quoted.fromMe,
        },
        message: { conversation: quoted.content },
      };
    }
    return evoFetch(`/message/sendText/${instanceName}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  /**
   * Busca a mídia de uma mensagem recebida como base64.
   * Usado pra baixar imagem/áudio/vídeo/doc que chegam e salvar no nosso Storage
   * (a URL .enc do WhatsApp não é acessível diretamente).
   */
  async getBase64FromMedia(
    messageId: string,
    convertToMp4 = false,
    // `{ key, message }` já aberto. Sem ele, a Evolution busca a mensagem pelo
    // id e só abre alguns envoltórios -- a foto de um álbum vinha sem arquivo.
    mensagemAberta?: unknown
  ): Promise<{ base64: string; mimetype: string } | null> {
    const instanceName = resolveInstance();
    try {
      const res = await evoFetch<{ base64?: string; media?: string; mimetype?: string }>(
        `/chat/getBase64FromMediaMessage/${instanceName}`,
        {
          method: "POST",
          body: JSON.stringify({
            message: mensagemAberta ?? { key: { id: messageId } },
            convertToMp4,
          }),
        }
      );
      const base64 = res.base64 ?? res.media;
      if (!base64) return null;
      return { base64, mimetype: res.mimetype ?? "application/octet-stream" };
    } catch (e) {
      console.warn("[getBase64FromMedia] falhou:", e instanceof Error ? e.message : e);
      return null;
    }
  },

  /**
   * Marca mensagens como lidas no WhatsApp (sincroniza o "visto" entre CRM e celular).
   * Recebe as keys das mensagens (remoteJid, fromMe, id) e dispara o read receipt.
   */
  async markAsRead(
    messages: Array<{ remoteJid: string; fromMe: boolean; id: string }>
  ): Promise<unknown> {
    if (messages.length === 0) return null;
    const instanceName = resolveInstance();
    return evoFetch(`/chat/markMessageAsRead/${instanceName}`, {
      method: "POST",
      body: JSON.stringify({ readMessages: messages }),
    });
  },

  /**
   * Resolve o JID canônico de um número individual via onWhatsApp check.
   * Números BR têm alias com/sem o nono dígito (5534 9 9143... vs 5534 9143...);
   * delete/edit exigem o JID exato da conta — com o alias errado o WhatsApp
   * ignora o revoke/edit silenciosamente (a Evolution ainda retorna 201).
   * Em caso de falha na consulta, retorna o JID original (best-effort).
   */
  async resolveCanonicalJid(remoteJid: string): Promise<string> {
    if (remoteJid.endsWith("@g.us")) return remoteJid;
    const instanceName = resolveInstance();
    try {
      const res = await evoFetch<Array<{ exists: boolean; jid?: string }>>(
        `/chat/whatsappNumbers/${instanceName}`,
        {
          method: "POST",
          body: JSON.stringify({ numbers: [jidToNumber(remoteJid)] }),
        }
      );
      const hit = res?.[0];
      return hit?.exists && hit.jid ? hit.jid : remoteJid;
    } catch (e) {
      console.warn("[resolveCanonicalJid] falhou:", e instanceof Error ? e.message : e);
      return remoteJid;
    }
  },

  /**
   * Apaga uma mensagem "para todos" (revoke). Só funciona pra mensagens
   * enviadas por nós (fromMe) e dentro da janela permitida pelo WhatsApp (~2 dias).
   */
  async deleteMessageForEveryone(key: {
    id: string;
    remoteJid: string;
    fromMe: boolean;
    participant?: string;
  }): Promise<unknown> {
    const instanceName = resolveInstance();
    return evoFetch(`/chat/deleteMessageForEveryone/${instanceName}`, {
      method: "DELETE",
      body: JSON.stringify(key),
    });
  },

  /**
   * Edita o texto de uma mensagem já enviada.
   * WhatsApp só permite editar mensagens próprias em até ~15 minutos.
   */
  async updateMessage(
    remoteJid: string,
    key: { id: string; remoteJid: string; fromMe: boolean },
    text: string
  ): Promise<unknown> {
    const instanceName = resolveInstance();
    return evoFetch(`/chat/updateMessage/${instanceName}`, {
      method: "POST",
      body: JSON.stringify({
        number: jidToNumber(remoteJid),
        key,
        text,
      }),
    });
  },

  /**
   * Envia áudio como push-to-talk (mensagem de voz).
   * Aceita URL pública ou base64. Evolution converte pra OGG Opus se precisar.
   */
  async sendAudio(remoteJid: string, audioUrl: string): Promise<EvolutionSendMediaResponse> {
    const instanceName = resolveInstance();
    return evoFetch(`/message/sendWhatsAppAudio/${instanceName}`, {
      method: "POST",
      body: JSON.stringify({
        number: jidToNumber(remoteJid),
        audio: audioUrl,
      }),
    });
  },

  /**
   * Envia mídia (imagem, vídeo ou documento) via URL pública.
   */
  async sendMedia(
    remoteJid: string,
    payload: Omit<EvolutionSendMediaPayload, "number">
  ): Promise<EvolutionSendMediaResponse> {
    const instanceName = resolveInstance();
    return evoFetch(`/message/sendMedia/${instanceName}`, {
      method: "POST",
      body: JSON.stringify({
        number: jidToNumber(remoteJid),
        ...payload,
      }),
    });
  },

  /**
   * Envia figurinha (sticker). Aceita URL pública (webp) ou base64.
   */
  async sendSticker(remoteJid: string, stickerUrl: string): Promise<EvolutionSendMediaResponse> {
    const instanceName = resolveInstance();
    return evoFetch(`/message/sendSticker/${instanceName}`, {
      method: "POST",
      body: JSON.stringify({
        number: jidToNumber(remoteJid),
        sticker: stickerUrl,
      }),
    });
  },

  async findWebhook(): Promise<EvolutionWebhookConfig | null> {
    const instanceName = resolveInstance();
    try {
      return await evoFetch<EvolutionWebhookConfig>(`/webhook/find/${instanceName}`, {
        method: "GET",
      });
    } catch (e) {
      if (e instanceof EvolutionError && e.status === 404) return null;
      throw e;
    }
  },
  };
}

/** Instância padrão (a do .env) — mantém funcionando tudo que já existia. */
export const evolution = makeEvolution();

/** Operações da Evolution na instância (loja) informada. */
export function evolutionFor(instanceName: string) {
  return makeEvolution(instanceName);
}

/**
 * Mapeia estado da Evolution → enum do nosso banco (whatsapp_instances.status).
 */
export function mapEvolutionStateToDb(
  state: string | null | undefined
): "connected" | "disconnected" | "connecting" | "qr" | "close" {
  switch (state) {
    case "open":
      return "connected";
    case "connecting":
      return "connecting";
    case "close":
      return "disconnected";
    default:
      return "disconnected";
  }
}
