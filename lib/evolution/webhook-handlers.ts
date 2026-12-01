/**
 * Processadores de cada tipo de evento do webhook da Evolution API.
 * Usam o cliente service-role do Supabase (bypass RLS) — esta lib só roda
 * dentro da route handler do webhook.
 */
import { after } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import type { Json, MessageType } from "@/types/database";
import { mapEvolutionStateToDb } from "@/lib/evolution/client";
import {
  isWithinBusinessHours,
  DEFAULT_BUSINESS_HOURS,
  type BusinessHoursConfig,
  type AutoReplyConfig,
} from "@/lib/business-hours";
import { resolveTemplate } from "@/lib/format/template";
import { runSalesbotForMessage } from "@/lib/salesbot/engine";
import { urlPublica } from "@/lib/supabase/endereco";
import { cartoesParaTexto, lerVcard, previaDoCartao } from "@/lib/format/cartao-contato";
import {
  desembrulhar,
  descreverMensagemEspecial,
  ehAvisoDeAlbum,
  idDaMensagemEditada,
} from "./mensagem-especial";
import type {
  MessagesUpsertData,
  MessagesUpdateData,
  ConnectionUpdateData,
  ContactsUpsertData,
  WhatsAppMessageContent,
} from "./webhook-types";

function jidToPhone(jid: string): string | null {
  const match = jid.match(/^(\d+)@/);
  return match?.[1] ?? null;
}

function isGroupJid(jid: string): boolean {
  return jid.endsWith("@g.us");
}

/**
 * Converte valores numéricos do WhatsApp pra inteiro.
 * O Baileys serializa campos grandes (fileLength, seconds) como objeto
 * Long `{ low, high, unsigned }` em vez de número — Postgres rejeita isso.
 * Aceita number, string numérica ou o objeto Long.
 */
function toInt(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === "string") {
    const n = parseInt(v, 10);
    return Number.isNaN(n) ? null : n;
  }
  if (typeof v === "object" && v !== null && "low" in v) {
    const o = v as { low?: number; high?: number };
    const low = (o.low ?? 0) >>> 0;
    const high = o.high ?? 0;
    return high * 4294967296 + low;
  }
  return null;
}

/**
 * Remove campos pesados (base64 da mídia, thumbnails) do payload antes de
 * guardar em raw_payload — senão cada imagem/vídeo recebido infla o banco.
 * A mídia em si é baixada e salva no Storage separadamente.
 */
function sanitizeRawPayload(data: MessagesUpsertData): unknown {
  try {
    const clone = JSON.parse(JSON.stringify(data)) as {
      message?: Record<string, unknown>;
    };
    const m = clone.message;
    if (m) {
      delete m.base64;
      for (const k of [
        "imageMessage",
        "videoMessage",
        "audioMessage",
        "documentMessage",
        "stickerMessage",
      ]) {
        const node = m[k] as Record<string, unknown> | undefined;
        if (node) {
          delete node.jpegThumbnail;
          delete node.thumbnail;
        }
      }
    }
    return clone;
  } catch {
    return data;
  }
}

function extractMessageContent(embrulhada: WhatsAppMessageContent | null): {
  type: MessageType;
  content: string | null;
  mediaUrl: string | null;
  mediaMimetype: string | null;
  mediaFilename: string | null;
  mediaSize: number | null;
  mediaCaption: string | null;
  duration: number | null;
} {
  const base = {
    type: "unknown" as MessageType,
    content: null as string | null,
    mediaUrl: null as string | null,
    mediaMimetype: null as string | null,
    mediaFilename: null as string | null,
    mediaSize: null as number | null,
    mediaCaption: null as string | null,
    duration: null as number | null,
  };
  const msg = desembrulhar(embrulhada).mensagem;
  if (!msg) return base;

  if (msg.conversation) return { ...base, type: "text", content: msg.conversation };
  if (msg.extendedTextMessage?.text)
    return { ...base, type: "text", content: msg.extendedTextMessage.text };

  if (msg.imageMessage) {
    return {
      ...base,
      type: "image",
      content: msg.imageMessage.caption ?? null,
      mediaUrl: msg.imageMessage.url ?? null,
      mediaMimetype: msg.imageMessage.mimetype ?? null,
      mediaSize: toInt(msg.imageMessage.fileLength),
      mediaCaption: msg.imageMessage.caption ?? null,
    };
  }
  if (msg.videoMessage) {
    return {
      ...base,
      type: "video",
      content: msg.videoMessage.caption ?? null,
      mediaUrl: msg.videoMessage.url ?? null,
      mediaMimetype: msg.videoMessage.mimetype ?? null,
      mediaSize: toInt(msg.videoMessage.fileLength),
      mediaCaption: msg.videoMessage.caption ?? null,
      duration: toInt(msg.videoMessage.seconds),
    };
  }
  if (msg.audioMessage) {
    return {
      ...base,
      type: "audio",
      mediaUrl: msg.audioMessage.url ?? null,
      mediaMimetype: msg.audioMessage.mimetype ?? null,
      duration: toInt(msg.audioMessage.seconds),
    };
  }
  if (msg.documentMessage) {
    return {
      ...base,
      type: "document",
      mediaUrl: msg.documentMessage.url ?? null,
      mediaMimetype: msg.documentMessage.mimetype ?? null,
      mediaFilename: msg.documentMessage.fileName ?? msg.documentMessage.title ?? null,
      mediaSize: toInt(msg.documentMessage.fileLength),
    };
  }
  if (msg.stickerMessage) {
    return {
      ...base,
      type: "sticker",
      mediaUrl: msg.stickerMessage.url ?? null,
      mediaMimetype: msg.stickerMessage.mimetype ?? null,
    };
  }
  if (msg.contactMessage) {
    const cartao = lerVcard(msg.contactMessage.vcard ?? "", msg.contactMessage.displayName);
    return { ...base, type: "contact", content: cartao ? cartoesParaTexto([cartao]) : null };
  }
  if (msg.contactsArrayMessage) {
    const cartoes = (msg.contactsArrayMessage.contacts ?? []).flatMap(
      (c) => lerVcard(c.vcard ?? "", c.displayName) ?? []
    );
    return { ...base, type: "contact", content: cartoes.length ? cartoesParaTexto(cartoes) : null };
  }
  if (msg.reactionMessage)
    return { ...base, type: "reaction", content: msg.reactionMessage.text };

  // Localização, edição, pedido do catálogo, resposta de botão... (ver o módulo)
  const especial = descreverMensagemEspecial(msg);
  if (especial) return { ...base, type: especial.type, content: especial.content };

  return base;
}

function mapStatus(s?: string): "pending" | "sent" | "delivered" | "read" | "failed" {
  switch (s) {
    case "READ":
    case "PLAYED":
      return "read";
    case "DELIVERY_ACK":
      return "delivered";
    case "SERVER_ACK":
      return "sent";
    case "PENDING":
      return "pending";
    case "ERROR":
      return "failed";
    default:
      return "sent";
  }
}

async function getOrCreateInstance(instanceName: string) {
  const supabase = createServiceClient();
  const { data: existing } = await supabase
    .from("whatsapp_instances")
    .select("id")
    .eq("instance_name", instanceName)
    .single();
  if (existing) return existing.id;

  const { data: created, error } = await supabase
    .from("whatsapp_instances")
    .insert({ instance_name: instanceName, status: "connected" })
    .select("id")
    .single();
  if (error || !created) throw new Error(`Falha ao criar instância: ${error?.message}`);
  return created.id;
}

async function getOrCreateContact(
  instanceId: string,
  remoteJid: string,
  pushName: string | null,
  // Quando o contato é identificado por LID, o telefone de verdade vem aqui.
  // Sem isso gravávamos o número interno do WhatsApp como telefone.
  remoteJidAlt?: string | null
) {
  const supabase = createServiceClient();
  const phone = jidToPhone(remoteJidAlt ?? "") ?? jidToPhone(remoteJid);
  const isGroup = isGroupJid(remoteJid);

  const { data: existing } = await supabase
    .from("contacts")
    .select("id, name, push_name")
    .eq("instance_id", instanceId)
    .eq("whatsapp_id", remoteJid)
    .single();

  if (existing) {
    // Atualiza push_name se mudou
    if (pushName && pushName !== existing.push_name) {
      await supabase
        .from("contacts")
        .update({ push_name: pushName, last_contact_at: new Date().toISOString() })
        .eq("id", existing.id);
    } else {
      await supabase
        .from("contacts")
        .update({ last_contact_at: new Date().toISOString() })
        .eq("id", existing.id);
    }
    return existing.id;
  }

  const { data: created, error } = await supabase
    .from("contacts")
    .insert({
      instance_id: instanceId,
      whatsapp_id: remoteJid,
      phone,
      push_name: pushName,
      // Sem nome conhecido, fica nulo em vez do telefone: a tela ja mostra o
      // numero quando nao ha nome, e gravar o telefone aqui o fixaria para
      // sempre -- quando o cliente escrevesse e revelasse o nome, so o
      // push_name seria atualizado e a conversa seguiria com o numero.
      name: pushName,
      is_group: isGroup,
      last_contact_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (created) return created.id;

  // Race condition: contacts.upsert paralelo criou o mesmo JID entre nosso
  // SELECT e INSERT (duplicate key 23505). Re-busca o existente e segue.
  if (error?.code === "23505") {
    const { data: raced } = await supabase
      .from("contacts")
      .select("id")
      .eq("instance_id", instanceId)
      .eq("whatsapp_id", remoteJid)
      .maybeSingle();
    if (raced) {
      await supabase
        .from("contacts")
        .update({ last_contact_at: new Date().toISOString() })
        .eq("id", raced.id);
      return raced.id;
    }
  }
  throw new Error(`Falha ao criar contato: ${error?.message ?? "sem detalhe"}`);
}

async function getOrCreateConversation(
  instanceId: string,
  contactId: string,
  remoteJid: string
) {
  const supabase = createServiceClient();
  const { data: existing } = await supabase
    .from("conversations")
    .select("id")
    .eq("instance_id", instanceId)
    .eq("remote_jid", remoteJid)
    .single();
  if (existing) return { id: existing.id, created: false };

  const { data: created, error } = await supabase
    .from("conversations")
    .insert({
      instance_id: instanceId,
      contact_id: contactId,
      remote_jid: remoteJid,
    })
    .select("id")
    .single();
  if (created) return { id: created.id, created: true };

  // Race condition (duplicate key): outro webhook criou a conversa em paralelo
  if (error?.code === "23505") {
    const { data: raced } = await supabase
      .from("conversations")
      .select("id")
      .eq("instance_id", instanceId)
      .eq("remote_jid", remoteJid)
      .maybeSingle();
    if (raced) return { id: raced.id, created: false };
  }
  throw new Error(`Falha ao criar conversa: ${error?.message ?? "sem detalhe"}`);
}

type AdReferral = {
  ctwaClid: string | null;
  sourceId: string | null;
  title: string | null;
  sourceUrl: string | null;
};

// Extrai os dados do anúncio Click-to-WhatsApp (externalAdReply). A Evolution
// manda esses dados em `data.contextInfo` — IRMÃO de `data.message`, não filho —
// então recebe o payload inteiro do webhook e procura em qualquer profundidade.
function extractAdReferral(payload: unknown): AdReferral | null {
  function findAdReply(o: unknown, depth: number): Record<string, unknown> | null {
    if (!o || typeof o !== "object" || depth > 6) return null;
    const rec = o as Record<string, unknown>;
    if (rec.externalAdReply && typeof rec.externalAdReply === "object") {
      return rec.externalAdReply as Record<string, unknown>;
    }
    for (const k of Object.keys(rec)) {
      const found = findAdReply(rec[k], depth + 1);
      if (found) return found;
    }
    return null;
  }
  const ad = findAdReply(payload, 0);
  if (!ad) return null;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    ctwaClid: str(ad.ctwaClid),
    sourceId: str(ad.sourceId),
    title: str(ad.title),
    sourceUrl: str(ad.sourceUrl) ?? str(ad.mediaUrl),
  };
}

/**
 * Id (na Evolution) da mensagem que o cliente citou ao responder.
 *
 * O WhatsApp guarda isso em `contextInfo.stanzaId`, mas o contextInfo aparece
 * em lugar diferente conforme o tipo da mensagem: dentro de
 * extendedTextMessage, de imageMessage, ou solto como irmão de `message`.
 * Procurar em qualquer profundidade evita depender desse detalhe -- mesma
 * abordagem usada para os dados de anúncio.
 */
function extractQuotedId(payload: unknown): string | null {
  // Busca em largura, e nunca entra em `quotedMessage`: lá dentro vem uma cópia
  // da mensagem citada, com o contextInfo DELA. Descer ali faria a resposta
  // apontar para a mensagem errada -- a que o cliente citou da vez anterior.
  const fila: Array<{ no: unknown; prof: number }> = [{ no: payload, prof: 0 }];
  while (fila.length > 0) {
    const atual = fila.shift();
    if (!atual) break;
    const { no, prof } = atual;
    if (!no || typeof no !== "object" || prof > 6) continue;
    const rec = no as Record<string, unknown>;
    if (typeof rec.stanzaId === "string" && rec.stanzaId) return rec.stanzaId;
    for (const k of Object.keys(rec)) {
      if (k === "quotedMessage") continue;
      fila.push({ no: rec[k], prof: prof + 1 });
    }
  }
  return null;
}

async function ensureLeadForContact(
  instanceId: string,
  contactId: string,
  conversationId: string,
  adRef?: AdReferral | null
) {
  const supabase = createServiceClient();
  const { data: existing } = await supabase
    .from("leads")
    .select("id")
    .eq("contact_id", contactId)
    .maybeSingle();
  if (existing) return existing.id;

  // Etapa inicial do funil "Sem vendedor" — leads novos nascem sem dono. Ao
  // serem atribuídos (SalesBot/manual), o gatilho do banco os leva para a etapa
  // inicial do vendedor (migração 0032). Sem etapa marcada, a mais à esquerda.
  const { data: stage } = await supabase
    .from("pipeline_stages")
    .select("id")
    .eq("instance_id", instanceId)
    .is("user_id", null)
    .order("is_initial", { ascending: false })
    .order("position", { ascending: true })
    .limit(1)
    .single();
  if (!stage) return null;

  // Pega dados do contato pra preencher nome/phone do lead
  const { data: contact } = await supabase
    .from("contacts")
    .select("name, push_name, phone, is_group")
    .eq("id", contactId)
    .single();
  // Não cria lead pra grupos
  if (contact?.is_group) return null;

  const { data: created } = await supabase
    .from("leads")
    .insert({
      contact_id: contactId,
      conversation_id: conversationId,
      stage_id: stage.id,
      name: contact?.name ?? contact?.push_name ?? null,
      phone: contact?.phone ?? null,
      source: adRef ? "meta_ads" : "whatsapp",
      ad_name: adRef?.title ?? null,
      ctwa_clid: adRef?.ctwaClid ?? null,
      ctwa_source_id: adRef?.sourceId ?? null,
      status: "open",
      last_contact_at: new Date().toISOString(),
    })
    .select("id")
    .single();

  // Primeiro contato: dispara o evento da etapa inicial (ex.: "Novo Lead" →
  // Contact). Vale para todo mundo que chama no WhatsApp, sem palavra-chave.
  // Fora do caminho crítico: se o Meta falhar, a mensagem já está registrada.
  if (created?.id) {
    const idDoLead = created.id;
    after(async () => {
      try {
        const { fireStageEvent } = await import("@/lib/meta/stage-events");
        await fireStageEvent(idDoLead, stage.id);
      } catch (e) {
        console.error("[meta] falha no evento de primeiro contato:", (e as Error).message);
      }
    });
  }

  return created?.id ?? null;
}

function extFromMime(mime: string | null): string {
  if (!mime) return "bin";
  const map: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/ogg": "ogg",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "application/pdf": "pdf",
  };
  if (map[mime]) return map[mime];
  const sub = mime.split("/")[1]?.split(";")[0];
  return sub || "bin";
}

/**
 * Baixa mídia recebida da Evolution (base64) e salva no Supabase Storage,
 * depois atualiza messages.media_url com a URL permanente.
 */
async function persistIncomingMedia(
  instanceId: string,
  evolutionMessageId: string,
  type: string,
  mimetypeHint: string | null,
  // Mensagem já aberta, para os envoltórios que a Evolution não abre sozinha.
  mensagemAberta?: unknown
) {
  try {
    const { evoFor } = await import("@/lib/evolution/instance");
    const evolution = await evoFor(instanceId);
    // Vídeos/arquivos grandes podem ainda não estar prontos na Evolution no
    // instante em que o webhook chega — tenta algumas vezes com intervalo curto.
    let media: { base64: string; mimetype: string } | null = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      media = await evolution.getBase64FromMedia(evolutionMessageId, false, mensagemAberta);
      if (media?.base64) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!media?.base64) {
      console.warn("[persistIncomingMedia] base64 indisponível após retries:", evolutionMessageId);
      return;
    }

    const mimetype = media.mimetype || mimetypeHint || "application/octet-stream";
    const ext = extFromMime(mimetype);
    const buffer = Buffer.from(media.base64, "base64");
    const path = `received/${instanceId}/${evolutionMessageId}.${ext}`;

    const supabase = createServiceClient();
    const { error: upErr } = await supabase.storage
      .from("contact-media")
      .upload(path, buffer, { contentType: mimetype, upsert: true });
    if (upErr) {
      console.warn("[persistIncomingMedia] upload falhou:", upErr.message);
      return;
    }

    const { data: pub } = supabase.storage.from("contact-media").getPublicUrl(path);
    await supabase
      .from("messages")
      .update({ media_url: urlPublica(pub.publicUrl), media_mimetype: mimetype })
      .eq("instance_id", instanceId)
      .eq("evolution_message_id", evolutionMessageId);
  } catch (e) {
    console.warn("[persistIncomingMedia] erro:", e instanceof Error ? e.message : e);
  }
}

export async function handleMessagesUpsert(instanceName: string, data: MessagesUpsertData) {
  const instanceId = await getOrCreateInstance(instanceName);

  // Em conversa com mensagens temporárias (e em outros envoltórios) a mensagem
  // de verdade -- inclusive edição e exclusão -- vem dentro de `.message`.
  const { mensagem, evolutionAbreSozinha } = desembrulhar(data.message);

  // Edições e exclusões (revoke) do WhatsApp chegam como `protocolMessage` no
  // fluxo de mensagens — não são mensagens reais. Tratamos e saímos cedo.
  const proto = (
    mensagem as unknown as {
      protocolMessage?: {
        key?: { id?: string };
        type?: string | number;
        editedMessage?: WhatsAppMessageContent;
      };
    } | null
  )?.protocolMessage;
  if (proto) {
    const supabase = createServiceClient();
    const typeStr = String(proto.type ?? "");
    if (proto.key?.id && typeStr.includes("REVOKE")) {
      await supabase
        .from("messages")
        .update({ is_deleted: true })
        .eq("instance_id", instanceId)
        .eq("evolution_message_id", proto.key.id);
    } else if (proto.key?.id && proto.editedMessage) {
      const edited = extractMessageContent(proto.editedMessage);
      await supabase
        .from("messages")
        .update({
          content: edited.content,
          media_caption: edited.mediaCaption,
          edited_at: new Date().toISOString(),
        })
        .eq("instance_id", instanceId)
        .eq("evolution_message_id", proto.key.id);
    }
    return;
  }

  // As fotos do álbum chegam uma a uma logo depois; o aviso em si é vazio.
  if (ehAvisoDeAlbum(mensagem)) return;

  // O `pushName` e o nome de quem ENVIOU. Na mensagem que a loja manda, isso e
  // o nome do perfil da propria loja -- e era gravado como se fosse o nome do
  // cliente. Era por isso que apareciam conversas chamadas "Vivence Home
  // Uberlandia" no lugar do contato.
  const contactId = await getOrCreateContact(
    instanceId,
    data.key.remoteJid,
    data.key.fromMe ? null : (data.pushName ?? null),
    data.key.remoteJidAlt ?? null
  );
  const conversation = await getOrCreateConversation(instanceId, contactId, data.key.remoteJid);
  const conversationId = conversation.id;

  // Cria lead automaticamente em "Novo Lead" se ainda não houver
  const leadId = await ensureLeadForContact(
    instanceId,
    contactId,
    conversationId,
    extractAdReferral(data)
  );

  const extracted = extractMessageContent(mensagem);
  const timestamp = new Date(data.messageTimestamp * 1000).toISOString();
  const supabase = createServiceClient();

  // Insert da mensagem (idempotente via unique constraint instance_id + evolution_message_id)
  // Mensagem citada: liga a resposta do cliente ao que ele citou, pra a tela
  // mostrar o trecho acima do balão -- como no WhatsApp. Sem isso o atendente
  // lê "pode ser esse" sem saber a que se refere.
  let replyToId: string | null = null;
  // Edição feita no celular: o aviso aparece citando a mensagem editada.
  const editadaId = idDaMensagemEditada(mensagem);
  const citadaId = editadaId ?? extractQuotedId(data);
  if (citadaId) {
    const { data: citada } = await supabase
      .from("messages")
      .select("id")
      .eq("instance_id", instanceId)
      .eq("evolution_message_id", citadaId)
      .maybeSingle();
    replyToId = citada?.id ?? null;
  }

  const { error: msgErr } = await supabase.from("messages").upsert(
    {
      conversation_id: conversationId,
      instance_id: instanceId,
      evolution_message_id: data.key.id,
      remote_jid: data.key.remoteJid,
      from_me: data.key.fromMe,
      sender_jid: data.key.participant ?? null,
      message_type: extracted.type,
      content: extracted.content,
      media_url: extracted.mediaUrl,
      media_mimetype: extracted.mediaMimetype,
      media_filename: extracted.mediaFilename,
      media_size: extracted.mediaSize,
      media_caption: extracted.mediaCaption,
      duration: extracted.duration,
      ...(replyToId ? { reply_to_id: replyToId } : {}),
      status: data.key.fromMe ? "sent" : "delivered",
      timestamp,
      raw_payload: sanitizeRawPayload(data) as Json,
    },
    { onConflict: "instance_id,evolution_message_id" }
  );

  if (msgErr) {
    console.error("[webhook] Falha ao inserir mensagem:", msgErr);
    throw new Error(msgErr.message);
  }

  if (editadaId) {
    await supabase
      .from("messages")
      .update({ edited_at: new Date().toISOString() })
      .eq("instance_id", instanceId)
      .eq("evolution_message_id", editadaId);
  }

  // Mídia recebida (não from_me): baixa da Evolution e salva no Storage
  // (a URL .enc do WhatsApp não é acessível). Best-effort.
  // Persiste mídia de mensagens recebidas E enviadas (do celular ou do CRM):
  // a URL .enc do WhatsApp não toca, então baixamos e salvamos no Storage.
  // Vale pra from_me também — áudio/foto que a loja manda pelo celular precisa
  // ficar tocável no CRM (o eco do webhook traz só a .enc).
  const MEDIA_TYPES = ["image", "video", "audio", "document", "sticker"];
  if (MEDIA_TYPES.includes(extracted.type) && data.key.id) {
    // Roda em segundo plano (após a resposta) pra não travar o webhook enquanto
    // baixa mídias grandes — o after() mantém a função viva até concluir.
    const mediaId = data.key.id;
    const mediaMime = extracted.mediaMimetype;
    const mensagemAberta = evolutionAbreSozinha ? undefined : { key: data.key, message: mensagem };
    after(() =>
      persistIncomingMedia(instanceId, mediaId, extracted.type, mediaMime, mensagemAberta)
    );
  }

  // Atualiza preview + unread_count na conversa
  const preview =
    extracted.type === "contact"
      ? previaDoCartao(extracted.content)
      : (extracted.content ??
        (extracted.type === "image"
          ? "📷 Imagem"
          : extracted.type === "video"
            ? "🎥 Vídeo"
            : extracted.type === "audio"
              ? "🎵 Áudio"
              : extracted.type === "document"
                ? "📄 Documento"
                : extracted.type === "sticker"
                  ? "Figurinha"
                  : "Mensagem"));

  // Mensagem do cliente → incrementa unread
  // Mensagem da loja (de qualquer lugar: CRM, celular, etc) → zera unread
  // (faz sentido: se a loja respondeu, ela viu)
  if (!data.key.fromMe) {
    // Cliente respondeu: o follow-up desta conversa cumpriu o papel e para.
    // Só conta resposta posterior ao início -- mensagens antigas reenviadas
    // numa reconexão não podem encerrá-lo.
    await supabase
      .from("follow_ups")
      .update({ status: "respondeu", encerrado_em: timestamp, proximo_em: null })
      .eq("conversation_id", conversationId)
      .eq("status", "ativo")
      .lt("iniciado_em", timestamp);

    const { data: conv } = await supabase
      .from("conversations")
      .select("unread_count")
      .eq("id", conversationId)
      .single();
    await supabase
      .from("conversations")
      .update({
        unread_count: (conv?.unread_count ?? 0) + 1,
        last_message_text: preview,
        last_message_at: timestamp,
        last_message_from_me: false,
      })
      .eq("id", conversationId);
  } else {
    // Loja enviou — zera unread + atualiza preview + marca como atendida (não é mais "novo cliente")
    await supabase
      .from("conversations")
      .update({
        unread_count: 0,
        last_message_text: preview,
        last_message_at: timestamp,
        last_message_from_me: true,
        answered_at: timestamp,
      })
      .eq("id", conversationId);

    // Palavra-chave move o lead sozinho: se o atendente escreveu a expressão
    // configurada numa etapa (ex.: "Segue orçamento"), o lead avança e o evento
    // do Meta dispara junto. Vale pra mensagem mandada do CRM ou do celular.
    const textoEnviado = extracted.content ?? "";
    if (textoEnviado.trim().length >= 3 && !isGroupJid(data.key.remoteJid)) {
      after(() => aplicarPalavraChave(instanceId, conversationId, textoEnviado));
    }
  }

  // Auto-resposta fora do horário comercial (apenas pra mensagens recebidas, não-grupo)
  if (!data.key.fromMe && !isGroupJid(data.key.remoteJid)) {
    let salesbotHandled = false;
    try {
      const salesbotResult = await runSalesbotForMessage({
        event: conversation.created ? "new_conversation" : "new_message",
        instanceId,
        conversationId,
        contactId,
        leadId,
        remoteJid: data.key.remoteJid,
        messageText: extracted.content,
        evolutionMessageId: data.key.id,
      });
      salesbotHandled = salesbotResult.responseSent || salesbotResult.handoff;
    } catch (e) {
      console.warn("[salesbot] falhou:", e instanceof Error ? e.message : e);
    }

    if (!salesbotHandled) {
      await maybeSendAutoReply(instanceName, conversationId, data.key.remoteJid, data.pushName ?? null);
    }
  }
}

async function maybeSendAutoReply(
  instanceName: string,
  conversationId: string,
  remoteJid: string,
  pushName: string | null
) {
  try {
    const supabase = createServiceClient();

    // Busca configs
    // Configurações são por loja: o horário e a mensagem automática da Probel
    // não valem para a Vivence.
    const { data: inst } = await supabase
      .from("whatsapp_instances")
      .select("id")
      .eq("instance_name", instanceName)
      .maybeSingle();
    const { data: settingsRows } = await supabase
      .from("settings")
      .select("key, value")
      .eq("instance_id", inst?.id ?? "")
      .in("key", ["business_hours", "auto_reply_outside_hours"]);

    const map = new Map(settingsRows?.map((r) => [r.key, r.value]) ?? []);
    const hoursConfig = map.get("business_hours") as Partial<BusinessHoursConfig> | undefined;
    const replyConfig = map.get("auto_reply_outside_hours") as Partial<AutoReplyConfig> | undefined;

    if (!hoursConfig?.enabled || !replyConfig?.enabled) return;
    if (!replyConfig.message?.trim()) return;

    const merged: BusinessHoursConfig = { ...DEFAULT_BUSINESS_HOURS, ...hoursConfig };
    if (isWithinBusinessHours(merged)) return; // dentro do horário, não responde

    // Anti-spam: só auto-responde se não respondeu nas últimas 12h
    const { data: conv } = await supabase
      .from("conversations")
      .select("auto_replied_at, contact_id")
      .eq("id", conversationId)
      .single();
    if (conv?.auto_replied_at) {
      const lastReply = new Date(conv.auto_replied_at).getTime();
      if (Date.now() - lastReply < 12 * 60 * 60 * 1000) return;
    }

    // Busca o contato pra resolver variáveis
    const { data: contact } = conv?.contact_id
      ? await supabase
          .from("contacts")
          .select("name, push_name, phone")
          .eq("id", conv.contact_id)
          .single()
      : { data: null };

    const resolvedMessage = resolveTemplate(replyConfig.message, {
      contactName: contact?.name ?? null,
      pushName: contact?.push_name ?? pushName,
      phone: contact?.phone ?? null,
    });

    // Envia via Evolution
    const { evolutionFor } = await import("@/lib/evolution/client");
    const evolution = evolutionFor(instanceName);
    const sent = await evolution.sendText(remoteJid, resolvedMessage);

    // Registra a auto-resposta na conversa + insere a msg no histórico
    const now = new Date().toISOString();
    await supabase
      .from("conversations")
      .update({
        auto_replied_at: now,
        last_message_text: resolvedMessage,
        last_message_at: now,
        last_message_from_me: true,
      })
      .eq("id", conversationId);

    const { data: convFull } = await supabase
      .from("conversations")
      .select("instance_id")
      .eq("id", conversationId)
      .single();

    if (convFull) {
      await supabase.from("messages").insert({
        conversation_id: conversationId,
        instance_id: convFull.instance_id,
        evolution_message_id: sent.key.id,
        remote_jid: remoteJid,
        from_me: true,
        message_type: "text",
        content: resolvedMessage,
        status: "sent",
        timestamp: now,
      });
    }

    console.log(`[auto-reply] enviado pra ${remoteJid}`);
  } catch (e) {
    console.warn("[auto-reply] falhou:", e instanceof Error ? e.message : e);
  }
}

export async function handleMessagesUpdate(instanceName: string, data: MessagesUpdateData) {
  const supabase = createServiceClient();
  const { data: instance } = await supabase
    .from("whatsapp_instances")
    .select("id")
    .eq("instance_name", instanceName)
    .single();
  if (!instance) return;

  const newStatus = mapStatus(data.status);

  // Atualiza status da mensagem e busca a conversa pra eventual recount de unread
  const { data: updated } = await supabase
    .from("messages")
    .update({ status: newStatus })
    .eq("instance_id", instance.id)
    .eq("evolution_message_id", data.keyId)
    .select("conversation_id, from_me, timestamp")
    .maybeSingle();

  // Mensagem RECEBIDA lida no celular ou em outro aparelho. Ler uma mensagem é
  // ter lido tudo o que veio antes, então só contam as que chegaram depois.
  //
  // Antes contava toda recebida sem status "read", e muita mensagem antiga nunca
  // recebe esse status: a confirmação de leitura religava o aviso de uma conversa
  // que acabara de ser vista. Por isso este evento só baixa o contador.
  if (updated && !updated.from_me && newStatus === "read") {
    const { count } = await supabase
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", updated.conversation_id)
      .eq("from_me", false)
      .gt("timestamp", updated.timestamp);

    const restantes = count ?? 0;
    await supabase
      .from("conversations")
      .update({ unread_count: restantes })
      .eq("id", updated.conversation_id)
      .gt("unread_count", restantes);
  }
}

/**
 * MESSAGES_DELETE: mensagem apagada (pelo celular, outro device ou via API).
 * A Evolution manda ou a key "espalhada" ({ remoteJid, fromMe, id }) ou o
 * objeto completo ({ id: <cuid interno>, key: {...} }). Marcamos is_deleted.
 */
export async function handleMessagesDelete(
  instanceName: string,
  data: { id?: string; key?: { id?: string } }
) {
  const evolutionMessageId = data.key?.id ?? data.id;
  if (!evolutionMessageId) return;

  const supabase = createServiceClient();
  const { data: instance } = await supabase
    .from("whatsapp_instances")
    .select("id")
    .eq("instance_name", instanceName)
    .single();
  if (!instance) return;

  await supabase
    .from("messages")
    .update({ is_deleted: true })
    .eq("instance_id", instance.id)
    .eq("evolution_message_id", evolutionMessageId);
}

/**
 * Quando o usuário lê uma conversa no celular (ou via outro device),
 * o WhatsApp/Evolution dispara `chats.update` com unreadCount: 0.
 * Sincronizamos o nosso banco pra refletir no CRM também (sumir o badge).
 */
type ChatUpdateData = {
  remoteJid?: string;
  unreadCount?: number;
  unreadMessages?: number;
  pinned?: boolean | string | null;
  muteEndTime?: number | string | null;
  archived?: boolean;
};

export async function handleChatsUpdate(
  instanceName: string,
  data: ChatUpdateData | ChatUpdateData[]
) {
  const supabase = createServiceClient();
  const { data: instance } = await supabase
    .from("whatsapp_instances")
    .select("id")
    .eq("instance_name", instanceName)
    .single();
  if (!instance) return;

  const list = Array.isArray(data) ? data : [data];

  for (const chat of list) {
    if (!chat.remoteJid) continue;

    const updates: { unread_count?: number; is_archived?: boolean } = {};

    // Algumas versões da Evolution mandam unreadCount, outras unreadMessages
    const unread = chat.unreadCount ?? chat.unreadMessages;
    if (typeof unread === "number") {
      // Se a última msg foi NOSSA (last_message_from_me=true), ignora valor > 0
      // (Evolution às vezes manda stale data — não queremos badge se a loja respondeu)
      const { data: conv } = await supabase
        .from("conversations")
        .select("last_message_from_me")
        .eq("instance_id", instance.id)
        .eq("remote_jid", chat.remoteJid)
        .maybeSingle();
      if (unread > 0 && conv?.last_message_from_me) {
        // ignora — vamos manter zerado
      } else {
        updates.unread_count = Math.max(0, unread);
      }
    }
    if (typeof chat.archived === "boolean") {
      updates.is_archived = chat.archived;
    }

    if (Object.keys(updates).length === 0) continue;

    await supabase
      .from("conversations")
      .update(updates)
      .eq("instance_id", instance.id)
      .eq("remote_jid", chat.remoteJid);
  }
}

/**
 * Atualiza presença do contato (digitando, online, gravando).
 * Evolution manda `presence.update` quando o contato muda estado.
 * Salva o status + timestamp; UI usa TTL pra mostrar / esconder.
 */
type PresenceUpdateData = {
  id: string; // remoteJid
  presences: {
    [jid: string]: {
      lastKnownPresence?: string;
    };
  };
};

export async function handlePresenceUpdate(
  instanceName: string,
  data: PresenceUpdateData
) {
  const supabase = createServiceClient();
  const { data: instance } = await supabase
    .from("whatsapp_instances")
    .select("id")
    .eq("instance_name", instanceName)
    .single();
  if (!instance) return;

  const now = new Date().toISOString();
  const entries = Object.entries(data.presences ?? {});
  for (const [jid, info] of entries) {
    const status = info?.lastKnownPresence ?? null;
    if (!status) continue;
    await supabase
      .from("contacts")
      .update({ presence_status: status, presence_updated_at: now })
      .eq("instance_id", instance.id)
      .eq("whatsapp_id", jid);
  }
}

export async function handleConnectionUpdate(instanceName: string, data: ConnectionUpdateData) {
  const supabase = createServiceClient();
  const status = mapEvolutionStateToDb(data.state);
  await supabase
    .from("whatsapp_instances")
    .update({
      status,
      last_connected_at: status === "connected" ? new Date().toISOString() : undefined,
      updated_at: new Date().toISOString(),
    })
    .eq("instance_name", instanceName);
}

export async function handleContactsUpsert(
  instanceName: string,
  data: ContactsUpsertData | ContactsUpsertData[]
) {
  const supabase = createServiceClient();
  const { data: instance } = await supabase
    .from("whatsapp_instances")
    .select("id")
    .eq("instance_name", instanceName)
    .single();
  if (!instance) return;

  const list = Array.isArray(data) ? data : [data];
  for (const c of list) {
    if (!c.remoteJid) continue;
    const phone = jidToPhone(c.remoteJid);
    await supabase.from("contacts").upsert(
      {
        instance_id: instance.id,
        whatsapp_id: c.remoteJid,
        phone,
        push_name: c.pushName ?? null,
        name: c.pushName ?? phone,
        profile_pic_url: c.profilePicUrl ?? null,
        is_group: isGroupJid(c.remoteJid),
      },
      { onConflict: "instance_id,whatsapp_id" }
    );
  }
}


/**
 * Move o lead de etapa quando o atendente envia a expressão configurada.
 *
 * Roda fora do caminho crítico (after) — se falhar, a mensagem já foi entregue
 * e registrada normalmente.
 */
async function aplicarPalavraChave(
  instanceId: string,
  conversationId: string,
  texto: string
) {
  try {
    const supabase = createServiceClient();
    const { data: lead } = await supabase
      .from("leads")
      .select("id, stage_id, assigned_to")
      .eq("conversation_id", conversationId)
      .maybeSingle();
    if (!lead) return;

    const { findStageByKeyword } = await import("@/lib/meta/stage-events");
    const etapa = await findStageByKeyword(instanceId, lead.assigned_to, texto);
    if (!etapa || etapa.id === lead.stage_id) return;

    const { data: nova } = await supabase
      .from("pipeline_stages")
      .select("name, is_won, is_lost")
      .eq("id", etapa.id)
      .maybeSingle();
    const status: "open" | "won" | "lost" = nova?.is_won
      ? "won"
      : nova?.is_lost
        ? "lost"
        : "open";

    await supabase.from("leads").update({ stage_id: etapa.id, status }).eq("id", lead.id);

    // Reaproveita o fluxo normal: registra no histórico e dispara o evento.
    const { handleLeadStageTransition } = await import("@/lib/leads/activity");
    await handleLeadStageTransition({
      leadId: lead.id,
      oldStageId: lead.stage_id,
      newStageId: etapa.id,
      newStatus: status,
      oldStatus: "open",
      newStageName: etapa.name,
      userId: null,
    });
  } catch (e) {
    console.error("[palavra-chave] falha ao mover o lead:", (e as Error).message);
  }
}
