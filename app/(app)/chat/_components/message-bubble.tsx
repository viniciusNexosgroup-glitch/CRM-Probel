"use client";

import { Fragment } from "react";
import { Check, CheckCheck, Clock, AlertTriangle, FileText, Mic, Image as ImageIcon, Video, Reply, Forward, Ban, Pencil, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatTime } from "@/lib/format/date";
import { dividirLinks } from "@/lib/format/links";
import { previaDoCartao } from "@/lib/format/cartao-contato";
import { CartoesContato } from "./cartao-contato";
import type { MessageRow } from "../types";

/** Mostra o texto da mensagem com os links clicáveis, abrindo em outra aba. */
function TextoComLinks({ texto }: { texto: string }) {
  return (
    <>
      {dividirLinks(texto).map((trecho, i) =>
        trecho.href ? (
          <a
            key={i}
            href={trecho.href}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-sky-400 underline underline-offset-2 hover:text-sky-300"
          >
            {trecho.texto}
          </a>
        ) : (
          <Fragment key={i}>{trecho.texto}</Fragment>
        )
      )}
    </>
  );
}

/**
 * True se a URL é "tocável" — não expira em pouco tempo.
 * Exclui domínios efêmeros do WhatsApp (mmg/pps/web.whatsapp.net) que expiram em ~2h.
 * Aceita Supabase Storage, Google Drive, Dropbox e outras URLs públicas.
 */
function isStableUrl(url: string | null): boolean {
  if (!url) return false;
  // URLs efêmeras do WhatsApp não vão funcionar pra renderizar
  if (/(?:mmg|pps|web)\.whatsapp\.net/.test(url)) return false;
  return /^https?:\/\//.test(url);
}

function StatusIcon({ status }: { status: MessageRow["status"] }) {
  switch (status) {
    case "read":
      return <CheckCheck className="h-3.5 w-3.5 text-sky-400" />;
    case "delivered":
      return <CheckCheck className="h-3.5 w-3.5 text-wa-textSecondary" />;
    case "sent":
      return <Check className="h-3.5 w-3.5 text-wa-textSecondary" />;
    case "pending":
      return <Clock className="h-3.5 w-3.5 text-wa-textSecondary" />;
    case "failed":
      return <AlertTriangle className="h-3.5 w-3.5 text-red-400" />;
    default:
      return null;
  }
}

function MediaPlaceholder({
  type: tipoOriginal,
  caption,
  filename,
  duration,
  mediaUrl,
  mimetype,
}: {
  type: MessageRow["message_type"];
  caption?: string | null;
  filename?: string | null;
  duration?: number | null;
  mediaUrl?: string | null;
  mimetype?: string | null;
}) {
  // Vídeo acima de 16 MB viaja pelo WhatsApp como documento -- nos dois
  // sentidos. Aqui continua sendo vídeo: o atendente assiste no player.
  const type: MessageRow["message_type"] =
    tipoOriginal === "document" && mimetype?.startsWith("video/") ? "video" : tipoOriginal;

  // Renderiza inline se for imagem com URL estável (Supabase Storage)
  if (type === "image" && mediaUrl && isStableUrl(mediaUrl)) {
    return (
      <div className="space-y-1">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={mediaUrl}
          alt={caption ?? "Imagem"}
          className="rounded-md max-w-full max-h-80 object-cover cursor-pointer"
          onClick={() => window.open(mediaUrl, "_blank")}
        />
        {caption && (
          <p className="text-sm whitespace-pre-wrap break-words">
            <TextoComLinks texto={caption} />
          </p>
        )}
      </div>
    );
  }

  // Vídeo com URL estável: player
  if (type === "video" && mediaUrl && isStableUrl(mediaUrl)) {
    return (
      <div className="space-y-1">
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <video
          src={mediaUrl}
          controls
          preload="metadata"
          className="rounded-md max-w-full max-h-80"
          playsInline
        />
        {caption && (
          <p className="text-sm whitespace-pre-wrap break-words">
            <TextoComLinks texto={caption} />
          </p>
        )}
        <a
          href={mediaUrl}
          target="_blank"
          rel="noreferrer"
          className="text-[10px] opacity-60 hover:underline inline-block"
        >
          Abrir em nova aba
        </a>
      </div>
    );
  }

  // Áudio com URL estável: player nativo
  if (type === "audio" && mediaUrl && isStableUrl(mediaUrl)) {
    return (
      <div className="min-w-[220px] py-1">
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <audio
          src={mediaUrl}
          controls
          preload="metadata"
          className="w-full h-8"
          style={{ filter: "invert(0.85)" }}
        />
        {duration && (
          <p className="text-[10px] opacity-60 mt-0.5">
            🎵 {duration}s
          </p>
        )}
      </div>
    );
  }

  // Documento com URL estável: link de download
  if (type === "document" && mediaUrl && isStableUrl(mediaUrl)) {
    return (
      <a
        href={mediaUrl}
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-2 px-2 py-1.5 rounded bg-black/20 hover:bg-black/30 transition-colors"
      >
        <FileText className="h-5 w-5 opacity-70" />
        <div className="text-sm min-w-0">
          <p className="font-medium truncate">{filename ?? caption ?? "Documento"}</p>
          <p className="text-xs opacity-70">Clique para abrir</p>
        </div>
      </a>
    );
  }

  // Sticker com URL estável: imagem pequena, sem moldura pesada
  if (type === "sticker" && mediaUrl && isStableUrl(mediaUrl)) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={mediaUrl}
        alt="Figurinha"
        className="w-32 h-32 object-contain"
      />
    );
  }

  // Fallback: placeholder
  const Icon =
    type === "image" ? ImageIcon : type === "video" ? Video : type === "audio" ? Mic : FileText;
  const label =
    type === "image"
      ? "Imagem"
      : type === "video"
        ? `Vídeo${duration ? ` · ${duration}s` : ""}`
        : type === "audio"
          ? `Áudio${duration ? ` · ${duration}s` : ""}`
          : type === "sticker"
            ? "Figurinha"
            : filename ?? "Documento";

  return (
    <div className="flex items-center gap-2 px-1 py-1">
      <Icon className="h-5 w-5 opacity-70" />
      <div className="text-sm">
        <p className="font-medium">{label}</p>
        {caption && (
          <p className="text-xs opacity-80 mt-0.5">
            <TextoComLinks texto={caption} />
          </p>
        )}
      </div>
    </div>
  );
}

function previewOf(msg: MessageRow): string {
  if (msg.message_type === "contact") return previaDoCartao(msg.content);
  if (msg.content) return msg.content;
  if (msg.media_caption) return msg.media_caption;
  switch (msg.message_type) {
    case "image":
      return "📷 Imagem";
    case "video":
      return "🎥 Vídeo";
    case "audio":
      return "🎵 Áudio";
    case "document":
      return msg.media_filename ?? "📄 Documento";
    case "sticker":
      return "🏷️ Figurinha";
    case "location":
      return "📍 Localização";
    default:
      return "Mensagem";
  }
}

export function MessageBubble({
  msg,
  quotedMessage,
  onReply,
  onForward,
  onEdit,
  onDelete,
}: {
  msg: MessageRow;
  quotedMessage?: MessageRow | null;
  onReply?: (msg: MessageRow) => void;
  onForward?: (msg: MessageRow) => void;
  onEdit?: (msg: MessageRow) => void;
  onDelete?: (msg: MessageRow) => void;
}) {
  const fromMe = msg.from_me;
  // Localização e tipo não reconhecido são texto (link do mapa, aviso). Antes
  // caíam no "Documento" que não abria, e parecia mensagem que não chegou.
  const isMedia = !["text", "reaction", "location", "unknown"].includes(msg.message_type);
  // Editar: só texto próprio não-apagado. Apagar: qualquer msg própria não-apagada.
  const canEdit = fromMe && !msg.is_deleted && msg.message_type === "text" && !!onEdit;
  const canDelete = fromMe && !msg.is_deleted && !!onDelete;

  return (
    <div
      className={cn(
        "group flex w-full items-center gap-2",
        fromMe ? "justify-end" : "justify-start"
      )}
    >
      {/* Botão de reply à esquerda em msgs from_me, à direita em recebidas */}
      {!fromMe && (onReply || onForward) && (
        <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1 transition-opacity">
          {onReply && (
            <button
              onClick={() => onReply(msg)}
              className="p-1.5 rounded-full bg-wa-panel hover:bg-wa-hover text-wa-textSecondary"
              title="Responder"
              aria-label="Responder"
            >
              <Reply className="h-3.5 w-3.5" />
            </button>
          )}
          {onForward && (
            <button
              onClick={() => onForward(msg)}
              className="p-1.5 rounded-full bg-wa-panel hover:bg-wa-hover text-wa-textSecondary"
              title="Encaminhar"
              aria-label="Encaminhar"
            >
              <Forward className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
      <div
        className={cn(
          "max-w-[75%] md:max-w-[65%] rounded-lg px-2.5 py-1.5 text-sm shadow-sm order-2",
          fromMe ? "bg-wa-bubbleOut text-wa-textPrimary" : "bg-wa-bubbleIn text-wa-textPrimary"
        )}
      >
        {quotedMessage && (
          <div
            className={cn(
              "mb-1.5 px-2 py-1 rounded border-l-2 text-xs",
              quotedMessage.from_me
                ? "bg-black/15 border-emerald-400 text-wa-textSecondary"
                : "bg-black/15 border-sky-400 text-wa-textSecondary"
            )}
          >
            <p
              className={cn(
                "text-[10px] font-medium",
                quotedMessage.from_me ? "text-emerald-400" : "text-sky-400"
              )}
            >
              {quotedMessage.from_me ? "Você" : "Cliente"}
            </p>
            <p className="truncate">{previewOf(quotedMessage)}</p>
          </div>
        )}
        {!quotedMessage && msg.reply_to_id && (
          // A mensagem citada não veio junto (muito antiga, ou apagada). Mesmo
          // assim é importante marcar que isto é uma resposta — sem a marca, o
          // atendente lê a frase solta e perde o contexto.
          <div className="mb-1.5 px-2 py-1 rounded border-l-2 text-xs bg-black/15 border-wa-border text-wa-textSecondary italic">
            Respondendo a uma mensagem anterior
          </div>
        )}
        {msg.is_deleted ? (
          <p className="italic text-wa-textSecondary flex items-center gap-1 pr-12">
            <Ban className="h-3.5 w-3.5 shrink-0" /> Mensagem apagada
          </p>
        ) : msg.message_type === "contact" ? (
          <CartoesContato texto={msg.content} />
        ) : isMedia ? (
          <MediaPlaceholder
            type={msg.message_type}
            caption={msg.media_caption ?? msg.content}
            filename={msg.media_filename}
            duration={msg.duration}
            mediaUrl={msg.media_url}
            mimetype={msg.media_mimetype}
          />
        ) : (
          <p className="whitespace-pre-wrap break-words pr-12">
            {msg.content ? (
              <TextoComLinks texto={msg.content} />
            ) : (
              <span className="opacity-60 italic">
                {msg.message_type === "location"
                  ? "📍 Localização (abra no celular para ver)"
                  : msg.message_type === "unknown"
                    ? "Tipo de mensagem que o CRM ainda não mostra. Veja no celular."
                    : "(mensagem sem conteúdo)"}
              </span>
            )}
          </p>
        )}
        <div className="float-right flex items-center gap-1 -mb-0.5 ml-2 mt-0.5">
          {msg.edited_at && !msg.is_deleted && (
            <span className="text-[10px] text-wa-textSecondary italic">editada</span>
          )}
          <span className="text-[10px] text-wa-textSecondary">{formatTime(msg.timestamp)}</span>
          {fromMe && <StatusIcon status={msg.status} />}
        </div>
      </div>
      {fromMe && (onReply || onForward || canEdit || canDelete) && (
        <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1 order-3 transition-opacity">
          {onReply && (
            <button
              onClick={() => onReply(msg)}
              className="p-1.5 rounded-full bg-wa-panel hover:bg-wa-hover text-wa-textSecondary"
              title="Responder"
              aria-label="Responder"
            >
              <Reply className="h-3.5 w-3.5" />
            </button>
          )}
          {onForward && (
            <button
              onClick={() => onForward(msg)}
              className="p-1.5 rounded-full bg-wa-panel hover:bg-wa-hover text-wa-textSecondary"
              title="Encaminhar"
              aria-label="Encaminhar"
            >
              <Forward className="h-3.5 w-3.5" />
            </button>
          )}
          {canEdit && (
            <button
              onClick={() => onEdit!(msg)}
              className="p-1.5 rounded-full bg-wa-panel hover:bg-wa-hover text-wa-textSecondary"
              title="Editar"
              aria-label="Editar"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}
          {canDelete && (
            <button
              onClick={() => onDelete!(msg)}
              className="p-1.5 rounded-full bg-wa-panel hover:bg-wa-hover text-wa-textSecondary hover:text-red-400"
              title="Apagar para todos"
              aria-label="Apagar para todos"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
