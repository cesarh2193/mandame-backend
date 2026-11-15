# Scripts del servidor

- `respaldo.sh` — respaldo de la base y de `uploads/` en `~/respaldos` (últimas 14 copias).
  Al terminar llama a `respaldo-drive.js` (se usa desde el backend, no se copia): sube a
  Google Drive → `Respaldos/<fecha>/` (base y ficha, últimas 14) y `Respaldos/Archivos/`
  (copia espejo de uploads/: solo sube lo nuevo), genera la ficha del servidor en PDF y
  manda un correo con el resultado (también si falla).
- `publicar.sh` — publica backend y/o frontend con vuelta atrás automática.

Se instalan en `~/mandame-scripts` (fuera del repo) para que un `git pull`
no cambie el script mientras está corriendo.

## Instalar o actualizar

```bash
cd /var/www/mandame-backend && git fetch -q
mkdir -p ~/mandame-scripts
for f in respaldo.sh publicar.sh; do git show origin/main:scripts/servidor/$f > ~/mandame-scripts/$f; done
chmod 700 ~/mandame-scripts/*.sh
```

## Respaldo automático todas las noches (3:30)

```bash
(crontab -l 2>/dev/null | grep -v mandame-scripts/respaldo.sh; \
 echo '30 3 * * * $HOME/mandame-scripts/respaldo.sh >> $HOME/respaldos/respaldo.log 2>&1') | crontab -
crontab -l
```

## Uso

```bash
~/mandame-scripts/respaldo.sh            # respaldo a mano
~/mandame-scripts/publicar.sh frontend   # o backend, o todo
tail -n 20 ~/respaldos/respaldo.log      # ver cómo salieron los respaldos nocturnos
```
