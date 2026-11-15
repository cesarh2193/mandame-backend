#!/usr/bin/env bash
# Publica Mandame en producción con una sola línea, con vuelta atrás automática.
#
# Uso:  ~/mandame-scripts/publicar.sh backend | frontend | todo
#
# Backend:  respaldo previo → git pull → npm ci → pm2 restart → prueba /api/health.
#           Si la prueba falla, vuelve solo a la versión anterior.
# Frontend: compila en una carpeta aparte y recién al final la cambia por la
#           publicada (la página nunca queda a medio compilar). Si falla, la
#           versión publicada no se toca. La anterior queda en dist-anterior.
#
# Volver atrás a mano después de publicar:
#   Backend:  cd /var/www/mandame-backend && git reset --hard <commit> && npm ci --omit=dev && pm2 restart mandame-backend
#   Frontend: cd /var/www/mandame-frontend && rm -rf dist && mv dist-anterior dist

set -euo pipefail

BACK="${BACK:-/var/www/mandame-backend}"
FRONT="${FRONT:-/var/www/mandame-frontend}"
PM2_APP="${PM2_APP:-mandame-backend}"
SCRIPTS="$(cd "$(dirname "$0")" && pwd)"

log() { echo "[$(date '+%T')] $*"; }

QUE="${1:-}"
case "$QUE" in
  backend|frontend|todo) ;;
  *) echo "Uso: $0 backend | frontend | todo"; exit 1 ;;
esac

# No publicar encima de cambios hechos a mano en el servidor.
verificar_limpio() {
  if [ -n "$(git -C "$1" status --porcelain --untracked-files=no)" ]; then
    log "Hay archivos modificados a mano en $1 — no publico para no pisarlos:"
    git -C "$1" status --short --untracked-files=no
    exit 1
  fi
}

# Devuelve 0 si hay commits nuevos en GitHub para publicar.
hay_cambios() {
  git -C "$1" fetch -q
  if [ "$(git -C "$1" rev-parse HEAD)" = "$(git -C "$1" rev-parse '@{u}')" ]; then
    log "$2: ya está al día, no hay nada nuevo para publicar."
    return 1
  fi
  log "$2: se va a publicar:"
  git -C "$1" log --oneline 'HEAD..@{u}' | sed 's/^/    /'
}

salud_backend() {
  for _ in $(seq 1 20); do
    curl -fsS --max-time 2 http://localhost:3000/api/health >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

publicar_backend() {
  verificar_limpio "$BACK"
  hay_cambios "$BACK" "Backend" || return 0
  local antes; antes="$(git -C "$BACK" rev-parse HEAD)"

  log "Respaldo previo a publicar..."
  "$SCRIPTS/respaldo.sh" | tail -n 1 || { log "Falló el respaldo: no publico."; exit 1; }

  git -C "$BACK" pull --ff-only -q
  if (cd "$BACK" && npm ci --omit=dev --no-audit --no-fund --loglevel=error) \
     && pm2 restart "$PM2_APP" >/dev/null && salud_backend; then
    log "Backend publicado y respondiendo ✓ ($(git -C "$BACK" log --oneline -1))"
  else
    log "El backend nuevo no respondió. Volviendo a la versión anterior..."
    git -C "$BACK" reset --hard -q "$antes"
    (cd "$BACK" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
    pm2 restart "$PM2_APP" >/dev/null
    if salud_backend; then log "Se volvió a la versión anterior ✓. Revisa: pm2 logs $PM2_APP --lines 50"
    else log "ATENCIÓN: la versión anterior tampoco responde. Revisa: pm2 logs $PM2_APP --lines 50"; fi
    exit 1
  fi
}

publicar_frontend() {
  verificar_limpio "$FRONT"
  hay_cambios "$FRONT" "Frontend" || return 0
  local antes; antes="$(git -C "$FRONT" rev-parse HEAD)"

  git -C "$FRONT" pull --ff-only -q
  rm -rf "$FRONT/dist-nuevo"
  if (cd "$FRONT" && npm ci --no-audit --no-fund --loglevel=error \
      && npx vite build --outDir dist-nuevo --emptyOutDir --logLevel error) \
     && [ -f "$FRONT/dist-nuevo/index.html" ]; then
    rm -f "$FRONT"/dist-nuevo/assets/*.map
    rm -rf "$FRONT/dist-anterior"
    mv "$FRONT/dist" "$FRONT/dist-anterior"
    mv "$FRONT/dist-nuevo" "$FRONT/dist"
    log "Frontend publicado ✓ ($(git -C "$FRONT" log --oneline -1)). La versión anterior quedó en dist-anterior."
  else
    log "La compilación falló: la página publicada NO se tocó. Volviendo el código a la versión anterior..."
    rm -rf "$FRONT/dist-nuevo"
    git -C "$FRONT" reset --hard -q "$antes"
    exit 1
  fi
}

case "$QUE" in
  backend)  publicar_backend ;;
  frontend) publicar_frontend ;;
  todo)     publicar_backend; publicar_frontend ;;
esac
