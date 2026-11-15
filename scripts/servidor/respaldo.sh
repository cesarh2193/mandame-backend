#!/usr/bin/env bash
# Respaldo de Mandame: base de datos + archivos subidos (DPI, fotos, boletas).
#
# Uso:        ~/mandame-scripts/respaldo.sh
# Automático: cron todas las noches (ver INSTALAR.md).
#
# Guarda en ~/respaldos:
#   base/MandameApp_AAAA-MM-DD_HHMM.sql.gz   volcado completo (tablas, procedimientos, triggers)
#   archivos/AAAA-MM-DD_HHMM/                copia de uploads/ (los archivos que no
#                                            cambiaron no ocupan espacio extra)
# Conserva las últimas $CONSERVAR copias de cada uno.
#
# Restaurar la base (¡pisa los datos actuales!):
#   gunzip < ~/respaldos/base/ARCHIVO.sql.gz | mysql -u USUARIO -p MandameApp
# Restaurar archivos:
#   rsync -a ~/respaldos/archivos/CARPETA/ /var/www/mandame-backend/uploads/

set -euo pipefail
umask 077   # los respaldos tienen datos personales: solo el dueño puede leerlos

APP_DIR="${APP_DIR:-/var/www/mandame-backend}"
DESTINO="${DESTINO:-$HOME/respaldos}"
CONSERVAR="${CONSERVAR:-14}"
FECHA="$(date +%Y-%m-%d_%H%M)"

log() { echo "[$(date '+%F %T')] $*"; }
falla() { log "ERROR: $*"; exit 1; }

for programa in mysqldump gzip rsync; do
  command -v "$programa" >/dev/null || falla "falta el programa $programa"
done
[ -f "$APP_DIR/.env" ] || falla "no encuentro $APP_DIR/.env"

# Lee una variable del .env del backend (sin cargar el archivo entero en el shell).
leer_env() { grep -E "^$1=" "$APP_DIR/.env" | tail -1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }
DB_HOST="$(leer_env DB_HOST)"; DB_HOST="${DB_HOST:-localhost}"
DB_PORT="$(leer_env DB_PORT)"; DB_PORT="${DB_PORT:-3306}"
DB_NAME="$(leer_env DB_NAME)"
DB_USER="$(leer_env DB_USER)"
DB_PASSWORD="$(leer_env DB_PASSWORD)"
[ -n "$DB_NAME" ] && [ -n "$DB_USER" ] || falla "faltan DB_NAME o DB_USER en el .env"

mkdir -p "$DESTINO/base" "$DESTINO/archivos"
chmod 700 "$DESTINO"

# La contraseña va en un archivo temporal (no en la línea de comando, donde
# cualquier usuario del servidor la vería con "ps").
CNF="$(mktemp)"
trap 'rm -f "$CNF" "${ARCHIVO:-}.tmp"' EXIT
printf '[client]\nhost=%s\nport=%s\nuser=%s\npassword="%s"\n' "$DB_HOST" "$DB_PORT" "$DB_USER" "$DB_PASSWORD" > "$CNF"

# 1) Base de datos. --single-transaction: copia consistente sin frenar el sistema.
ARCHIVO="$DESTINO/base/${DB_NAME}_${FECHA}.sql.gz"
log "Respaldando base $DB_NAME..."
mysqldump --defaults-extra-file="$CNF" --single-transaction --quick \
  --routines --triggers --events --no-tablespaces "$DB_NAME" | gzip -9 > "$ARCHIVO.tmp"
gzip -t "$ARCHIVO.tmp" || falla "el archivo comprimido quedó dañado"
zcat "$ARCHIVO.tmp" | tail -n 1 | grep -q "Dump completed" || falla "el volcado de la base quedó incompleto"
mv "$ARCHIVO.tmp" "$ARCHIVO"
log "Base OK: $ARCHIVO ($(du -h "$ARCHIVO" | cut -f1))"

# 2) Archivos subidos. --link-dest: lo que no cambió desde la copia anterior
#    se enlaza en vez de copiarse, así 14 copias ocupan casi lo mismo que una.
if [ -d "$APP_DIR/uploads" ]; then
  ANTERIOR="$(ls -1d "$DESTINO"/archivos/*/ 2>/dev/null | sort | tail -n 1 || true)"
  log "Respaldando archivos subidos..."
  rsync -a --delete ${ANTERIOR:+--link-dest="$ANTERIOR"} "$APP_DIR/uploads/" "$DESTINO/archivos/$FECHA/"
  log "Archivos OK: $DESTINO/archivos/$FECHA ($(find "$DESTINO/archivos/$FECHA" -type f | wc -l) archivos)"
else
  log "Aviso: no existe $APP_DIR/uploads, se omite la copia de archivos"
fi

# 3) Limpieza: conservar solo las últimas $CONSERVAR copias (por nombre/fecha).
ls -1 "$DESTINO"/base/*.sql.gz 2>/dev/null | sort | head -n -"$CONSERVAR" | xargs -r rm -f
ls -1d "$DESTINO"/archivos/*/ 2>/dev/null | sort | head -n -"$CONSERVAR" | xargs -r rm -rf

log "Respaldo terminado. Espacio usado por respaldos: $(du -sh "$DESTINO" | cut -f1). Disco libre: $(df -h "$DESTINO" | awk 'NR==2{print $4}')"
