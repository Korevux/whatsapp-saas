"use client";

import { useEffect } from "react";
import { CircleCheck, CircleX, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  connectResultMessage,
  type ConnectResult,
  type ConnectTone,
} from "../lib/connect-result";

// El texto va en el color normal de la página sobre un fondo tenue: los
// colores de aviso solos no dan suficiente contraste para leer (WCAG AA).
const TONE: Record<ConnectTone, { Icon: typeof CircleCheck; className: string }> = {
  success: {
    Icon: CircleCheck,
    className: "border-success/40 bg-success/10 [&>svg]:text-success",
  },
  warning: {
    Icon: TriangleAlert,
    className: "border-warning/40 bg-warning/10 [&>svg]:text-warning",
  },
  error: {
    Icon: CircleX,
    className: "border-destructive/40 bg-destructive/10 [&>svg]:text-destructive",
  },
};

/**
 * El aviso al volver de conectar una cuenta de Zernio o Conecta. La página
 * lo lee de la dirección (`?zernio=` / `?conecta=`) y se lo pasa ya resuelto,
 * así sale desde el primer pintado —sin parpadeo ni "cargando"—.
 *
 * Al montarse quita ese parámetro de la dirección: al recargar no debe
 * volver a salir el aviso, ni saltar solo a esta pestaña.
 */
export function ConnectResultNotice({ result }: { result: ConnectResult }) {
  const provider = result.provider;

  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(provider)) return;
    url.searchParams.delete(provider);
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [provider]);

  const { tone, text } = connectResultMessage(result);
  const { Icon, className } = TONE[tone];

  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-3 rounded-lg border px-4 py-3 text-sm",
        className,
      )}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <p className="leading-relaxed">{text}</p>
    </div>
  );
}
