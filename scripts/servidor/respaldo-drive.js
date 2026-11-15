// Segunda parte del respaldo nocturno (la llama respaldo.sh al terminar):
//   1. Arma la "Ficha del servidor" en PDF: qué hay instalado, dónde, cómo
//      está configurado y los pasos para reinstalar todo en un servidor nuevo.
//   2. Sube a Google Drive (cuenta de las boletas) en Respaldos/<fecha>/:
//      la base, los archivos subidos (cada N días) y la ficha.
//   3. Manda un correo con el resultado y la ficha adjunta — también si falla.
//
// Uso (lo hace respaldo.sh):
//   node scripts/servidor/respaldo-drive.js --base <archivo.sql.gz> --archivos <carpeta> --destino ~/respaldos
//   node scripts/servidor/respaldo-drive.js --fallo "mensaje" --log <archivo>
//
// Variables opcionales en el .env del backend:
//   RESPALDO_CORREO                  a quién avisar (por defecto SMTP_USER)
//   RESPALDO_DRIVE_CONSERVAR=14      cuántas carpetas de respaldo dejar en Drive
//   RESPALDO_DRIVE_ARCHIVOS_CADA_DIAS=2   cada cuántos días subir también los archivos
//   RESPALDO_DRIVE_ARCHIVOS_MAX_MB=2000   tope para subir los archivos a Drive

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
process.chdir(APP_DIR); // el .env y uploads/ se buscan desde la carpeta del backend

const { env } = await import('../../src/config/env.js');
const { pool } = await import('../../src/config/db.js');
const { enviarCorreo, correoConfigurado } = await import('../../src/utils/mailer.js');
const { obtenerDrive, buscarOCrearCarpeta } = await import('../../src/utils/googleDrive.js');
const { default: PDFDocument } = await import('pdfkit');

const FRONT_DIR = process.env.FRONT_DIR || path.resolve(APP_DIR, '..', 'mandame-frontend');
const CORREO = process.env.RESPALDO_CORREO || env.smtp.user;
const CONSERVAR_DRIVE = Number(process.env.RESPALDO_DRIVE_CONSERVAR || 14);
const ARCHIVOS_CADA_DIAS = Math.max(1, Number(process.env.RESPALDO_DRIVE_ARCHIVOS_CADA_DIAS || 2));
const ARCHIVOS_MAX_MB = Number(process.env.RESPALDO_DRIVE_ARCHIVOS_MAX_MB || 2000);

// ---------- utilidades ----------
function argumento(nombre) {
  const i = process.argv.indexOf(`--${nombre}`);
  return i > -1 ? process.argv[i + 1] : null;
}
function cmd(comando, timeout = 10000) {
  try {
    const salida = execSync(comando, { encoding: 'utf8', timeout, shell: '/bin/bash', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return /command not found|not found$/.test(salida) ? null : salida;
  } catch (err) {
    const salida = (err.stdout || '').trim();
    return salida && !/command not found/.test(salida) ? salida : null;
  }
}
function tamano(bytes) {
  if (bytes == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let n = Number(bytes);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
function escapar(t) {
  return String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
const ahora = new Date();
const fechaTexto = ahora.toLocaleString('es-GT', { dateStyle: 'full', timeStyle: 'short' });
// Hora local del servidor (no UTC), igual que los nombres de respaldo.sh: AAAA-MM-DD_HHMM
const dos = (n) => String(n).padStart(2, '0');
const sello = `${ahora.getFullYear()}-${dos(ahora.getMonth() + 1)}-${dos(ahora.getDate())}_${dos(ahora.getHours())}${dos(ahora.getMinutes())}`;
const hoy = sello.slice(0, 10);

// ---------- 1. Información del servidor ----------
function nombresEnv(archivo) {
  if (!fs.existsSync(archivo)) return null;
  return fs.readFileSync(archivo, 'utf8').split('\n')
    .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map(([, k, v]) => (v.trim() === '' || v.trim() === '""' ? `${k} (vacía)` : k));
}

function infoGit(dir) {
  if (!fs.existsSync(path.join(dir, '.git'))) return null;
  const remoto = (cmd(`git -C "${dir}" remote get-url origin`) || '').replace(/\/\/[^@/]+@/, '//');
  return {
    remoto,
    rama: cmd(`git -C "${dir}" rev-parse --abbrev-ref HEAD`),
    commit: cmd(`git -C "${dir}" log -1 --format="%h · %ad · %s" --date=short`)
  };
}

function infoNginx() {
  const archivos = [
    ...(fs.existsSync('/etc/nginx/sites-enabled') ? fs.readdirSync('/etc/nginx/sites-enabled').map((f) => `/etc/nginx/sites-enabled/${f}`) : []),
    ...(fs.existsSync('/etc/nginx/conf.d') ? fs.readdirSync('/etc/nginx/conf.d').filter((f) => f.endsWith('.conf')).map((f) => `/etc/nginx/conf.d/${f}`) : [])
  ];
  const lineas = [];
  const dominios = new Set();
  for (const archivo of archivos) {
    let texto;
    try { texto = fs.readFileSync(archivo, 'utf8'); } catch { lineas.push(`${archivo}: sin permiso de lectura`); continue; }
    const utiles = texto.split('\n').map((l) => l.trim())
      .filter((l) => /^(server_name|listen|root|proxy_pass|ssl_certificate |client_max_body_size)/.test(l));
    lineas.push(`${archivo}:`, ...utiles.map((l) => `   ${l}`));
    for (const l of utiles.filter((x) => x.startsWith('server_name'))) {
      l.replace('server_name', '').replace(';', '').trim().split(/\s+/)
        .filter((d) => d && d !== '_' && d !== 'localhost').forEach((d) => dominios.add(d));
    }
  }
  const certificados = [...dominios].map((d) => {
    const vence = cmd(`echo | openssl s_client -servername ${d} -connect ${d}:443 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null`);
    return `${d}: ${vence ? vence.replace('notAfter=', 'vence ') : 'sin HTTPS o no se pudo leer'}`;
  });
  return { lineas, certificados };
}

function infoUploads() {
  const base = path.join(APP_DIR, 'uploads');
  if (!fs.existsSync(base)) return [];
  const carpetas = ['personal', 'personal/documentos', 'boletas'].filter((c) => fs.existsSync(path.join(base, c)));
  return carpetas.map((c) => ({
    carpeta: `uploads/${c}`,
    archivos: cmd(`find "${path.join(base, c)}" -maxdepth 1 -type f | wc -l`),
    tamano: cmd(`du -sh "${path.join(base, c)}" | cut -f1`)
  }));
}

async function infoBase() {
  try {
    const [[{ version }]] = await pool.query('SELECT VERSION() AS version');
    const [[tam]] = await pool.query(
      `SELECT COUNT(*) AS tablas, SUM(data_length + index_length) AS bytes
       FROM information_schema.tables WHERE table_schema = ?`, [env.db.database]);
    const [grandes] = await pool.query(
      `SELECT table_name AS tabla, table_rows AS filas FROM information_schema.tables
       WHERE table_schema = ? ORDER BY table_rows DESC LIMIT 8`, [env.db.database]);
    const [[rut]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema = ?) AS rutinas,
              (SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema = ?) AS triggers`,
      [env.db.database, env.db.database]);
    const [[cuentas]] = await pool.query(`SELECT COUNT(*) AS usuarios, SUM(estado = 'A') AS activos FROM usuario`);
    return { version, ...tam, grandes, ...rut, ...cuentas };
  } catch (err) {
    return { error: err.message };
  }
}

async function recolectar() {
  const pm2 = (() => {
    try {
      return JSON.parse(cmd('pm2 jlist') || '[]').map((p) => ({
        nombre: p.name, estado: p.pm2_env?.status, carpeta: p.pm2_env?.pm_cwd, script: p.pm2_env?.pm_exec_path,
        reinicios: p.pm2_env?.restart_time, desde: p.pm2_env?.pm_uptime ? new Date(p.pm2_env.pm_uptime).toLocaleString('es-GT') : '—'
      }));
    } catch { return []; }
  })();
  return {
    servidor: {
      'Nombre': os.hostname(),
      'IP pública': cmd('curl -s --max-time 5 https://api.ipify.org') || '—',
      'IP interna': cmd("hostname -I | awk '{print $1}'") || '—',
      'Sistema': cmd("grep PRETTY_NAME /etc/os-release | cut -d= -f2 | tr -d '\"'") || os.type(),
      'Kernel': os.release(),
      'CPU / RAM': `${os.cpus().length} núcleos · ${tamano(os.totalmem())} de RAM`,
      'Disco /': cmd("df -h / | awk 'NR==2{print $2\" total, \"$3\" usado, \"$4\" libre (\"$5\")\"}'") || '—',
      'Encendido': cmd('uptime -p') || '—',
      'Zona horaria': cmd("timedatectl show -p Timezone --value") || Intl.DateTimeFormat().resolvedOptions().timeZone
    },
    versiones: {
      'Node.js': process.version, 'npm': cmd('npm -v'), 'pm2': cmd('pm2 -v'),
      'Nginx': (cmd('nginx -v 2>&1') || '—').replace('nginx version: ', ''),
      'MySQL (cliente)': cmd('mysql --version'), 'git': cmd('git --version'), 'certbot': cmd('certbot --version 2>&1')
    },
    pm2,
    apps: { backend: { carpeta: APP_DIR, ...infoGit(APP_DIR) }, frontend: { carpeta: FRONT_DIR, ...infoGit(FRONT_DIR) } },
    envBackend: nombresEnv(path.join(APP_DIR, '.env')),
    envFrontend: nombresEnv(path.join(FRONT_DIR, '.env')) || nombresEnv(path.join(FRONT_DIR, '.env.production')),
    nginx: infoNginx(),
    base: await infoBase(),
    uploads: infoUploads(),
    cron: (cmd('crontab -l 2>/dev/null') || '(sin tareas)').split('\n').filter((l) => l && !l.startsWith('#'))
  };
}

// ---------- 2. PDF ----------
function generarPDF(ficha, resumenRespaldo) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 40, bottom: 40, left: 46, right: 46 } });
    const partes = [];
    doc.on('data', (p) => partes.push(p));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    const ancho = doc.page.width - 92;
    const seccion = (t) => { doc.moveDown(0.6).font('Helvetica-Bold').fontSize(11).fillColor('#E4572E').text(t).moveDown(0.2).fillColor('#1F2430'); };
    const fila = (k, v) => { doc.font('Helvetica-Bold').fontSize(8.5).text(`${k}: `, { continued: true }).font('Helvetica').text(String(v ?? '—')); };
    const mono = (t) => { doc.font('Courier').fontSize(7.5).text(t, { width: ancho }); };
    const texto = (t) => { doc.font('Helvetica').fontSize(8.5).text(t, { width: ancho }); };

    doc.font('Helvetica-Bold').fontSize(16).fillColor('#1F2430').text('Ficha del servidor — Mandame');
    doc.font('Helvetica').fontSize(9).fillColor('#5B6170').text(`Generada con el respaldo del ${fechaTexto.replace(/\.$/, '')}. Sirve para reinstalar todo si el servidor falla.`);
    doc.fillColor('#1F2430');

    seccion('1. Servidor');
    Object.entries(ficha.servidor).forEach(([k, v]) => fila(k, v));

    seccion('2. Programas instalados');
    Object.entries(ficha.versiones).forEach(([k, v]) => fila(k, v || 'no instalado'));

    seccion('3. Aplicaciones');
    for (const [nombre, a] of Object.entries(ficha.apps)) {
      fila(nombre === 'backend' ? 'Backend' : 'Frontend', a.carpeta);
      if (a.remoto) { fila('   Repositorio', `${a.remoto} (rama ${a.rama})`); fila('   Versión publicada', a.commit); }
    }
    for (const p of ficha.pm2) {
      fila(`Proceso pm2 "${p.nombre}"`, `${p.estado} · ${p.script} · reinicios: ${p.reinicios} · desde ${p.desde}`);
    }

    seccion('4. Variables de configuración (.env) — solo nombres, sin valores');
    fila('Backend', (ficha.envBackend || ['(no hay .env)']).join(', '));
    fila('Frontend', (ficha.envFrontend || ['(no hay .env)']).join(', '));
    texto('Los valores NO se guardan en el respaldo por seguridad (contraseñas y llaves). Deben estar guardados en un gestor de contraseñas.');

    seccion('5. Base de datos');
    if (ficha.base.error) texto(`No se pudo consultar: ${ficha.base.error}`);
    else {
      fila('Nombre / motor', `${env.db.database} · MySQL ${ficha.base.version}`);
      fila('Tamaño', `${tamano(ficha.base.bytes)} en ${ficha.base.tablas} tablas · ${ficha.base.rutinas} procedimientos · ${ficha.base.triggers} triggers`);
      fila('Usuarios del sistema', `${ficha.base.usuarios} (${ficha.base.activos} activos)`);
      fila('Tablas más grandes', ficha.base.grandes.map((g) => `${g.tabla} (~${g.filas})`).join(', '));
    }

    seccion('6. Archivos subidos');
    if (!ficha.uploads.length) texto('No hay carpeta uploads/.');
    ficha.uploads.forEach((u) => fila(u.carpeta, `${u.archivos} archivos · ${u.tamano}`));

    seccion('7. Nginx (sitios publicados)');
    mono(ficha.nginx.lineas.join('\n') || '(sin configuración legible)');
    fila('Certificados HTTPS', ficha.nginx.certificados.join(' · ') || '—');

    seccion('8. Tareas programadas (cron)');
    mono(ficha.cron.join('\n'));

    seccion('9. Este respaldo');
    resumenRespaldo.forEach(([k, v]) => fila(k, v));

    // ---- Guía de reinstalación ----
    doc.addPage();
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#1F2430').text('Cómo reinstalar Mandame en un servidor nuevo');
    doc.font('Helvetica').fontSize(8.5).fillColor('#5B6170')
      .text('Pasos en orden. Usar los datos de la ficha (hoja anterior) y los archivos de la carpeta Respaldos de Google Drive.');
    doc.fillColor('#1F2430');
    const backRepo = ficha.apps.backend.remoto || 'https://github.com/<cuenta>/mandame-backend.git';
    const frontRepo = ficha.apps.frontend.remoto || 'https://github.com/<cuenta>/mandame-frontend.git';
    const pasos = [
      ['Servidor', `Ubuntu igual o más nuevo que "${ficha.servidor.Sistema}", con usuario "ubuntu" y acceso SSH por llave. Apuntar en el DNS los dominios de la sección 7 a la IP nueva.`],
      ['Programas', `sudo apt update && sudo apt install -y nginx mysql-server git rsync certbot python3-certbot-nginx\ncurl -fsSL https://deb.nodesource.com/setup_${process.versions.node.split('.')[0]}.x | sudo -E bash - && sudo apt install -y nodejs\nsudo npm install -g pm2`],
      ['Código', `sudo mkdir -p /var/www && sudo chown ubuntu:ubuntu /var/www && cd /var/www\ngit clone ${backRepo}\ngit clone ${frontRepo}`],
      ['Base de datos', `sudo mysql -e "CREATE DATABASE ${env.db.database} CHARACTER SET utf8mb4; CREATE USER 'mandame'@'localhost' IDENTIFIED BY 'CLAVE-NUEVA'; GRANT ALL ON ${env.db.database}.* TO 'mandame'@'localhost';"\ngunzip < ${env.db.database}_FECHA.sql.gz | mysql -u mandame -p ${env.db.database}`],
      ['Archivos subidos', `mkdir -p /var/www/mandame-backend/uploads\ntar -xzf archivos_FECHA.tar.gz -C /var/www/mandame-backend/uploads`],
      ['Configuración', 'Crear /var/www/mandame-backend/.env y /var/www/mandame-frontend/.env con las variables de la sección 4 (valores desde el gestor de contraseñas). Si se pierde JWT_SECRET, generar uno nuevo: todos vuelven a iniciar sesión. Si se pierde el token de Google Drive o la contraseña de aplicación de Gmail, generarlos de nuevo en la cuenta de Google.'],
      ['Backend', 'cd /var/www/mandame-backend && npm ci --omit=dev\npm2 start src/server.js --name mandame-backend && pm2 save && pm2 startup   (ejecutar el comando que muestra)'],
      ['Frontend', 'cd /var/www/mandame-frontend && npm ci && npm run build'],
      ['Nginx y HTTPS', 'Crear el sitio con los server_name, root y proxy_pass de la sección 7 en /etc/nginx/sites-available/, enlazarlo en sites-enabled, luego:\nsudo nginx -t && sudo systemctl reload nginx\nsudo certbot --nginx -d DOMINIO1 -d DOMINIO2'],
      ['Respaldos', 'Instalar ~/mandame-scripts y el cron nocturno siguiendo scripts/servidor/INSTALAR.md del backend.'],
      ['Verificar', 'curl http://localhost:3000/api/health  -> debe responder {"ok":true}\nEntrar al sistema, abrir un DPI y una boleta, y correr ~/mandame-scripts/respaldo.sh a mano.']
    ];
    pasos.forEach(([titulo, detalle], i) => {
      doc.moveDown(0.5).font('Helvetica-Bold').fontSize(9.5).text(`${i + 1}. ${titulo}`);
      const esComando = /^(sudo|cd|git|curl|gunzip|mkdir|tar|pm2)/m.test(detalle) && titulo !== 'Configuración';
      if (esComando) mono(detalle); else texto(detalle);
    });
    doc.end();
  });
}

// ---------- 3. Google Drive ----------
async function subirArchivo(drive, ruta, nombre, mimeType, carpetaId) {
  const { data } = await drive.files.create({
    requestBody: { name: nombre, parents: [carpetaId] },
    media: { mimeType, body: fs.createReadStream(ruta) },
    fields: 'id, webViewLink, size'
  });
  return data;
}

async function limpiarDrive(drive, raizId) {
  const { data } = await drive.files.list({
    q: `'${raizId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)', orderBy: 'name', pageSize: 1000
  });
  const sobran = (data.files || []).slice(0, Math.max(0, (data.files || []).length - CONSERVAR_DRIVE));
  // A la papelera (se puede recuperar 30 días), no borrado definitivo.
  for (const f of sobran) await drive.files.update({ fileId: f.id, requestBody: { trashed: true } });
  return sobran.length;
}

// ---------- 4. Correo ----------
function htmlCorreo({ ok, titulo, filas, nota, log }) {
  const color = ok ? '#2E7D32' : '#C62828';
  return `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;color:#1F2430;">
      <h2 style="color:${color};margin:0 0 8px;">${escapar(titulo)}</h2>
      <p style="color:#5B6170;margin:0 0 14px;">${escapar(fechaTexto)} · servidor ${escapar(os.hostname())}</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px;">
        ${filas.map(([k, v]) => `<tr><td style="padding:6px 8px;border-bottom:1px solid #eee;font-weight:bold;width:40%;">${escapar(k)}</td><td style="padding:6px 8px;border-bottom:1px solid #eee;">${v}</td></tr>`).join('')}
      </table>
      ${nota ? `<p style="margin-top:14px;">${nota}</p>` : ''}
      ${log ? `<pre style="background:#f6f6f6;padding:10px;font-size:11px;white-space:pre-wrap;">${escapar(log)}</pre>` : ''}
      <p style="color:#8B92A0;font-size:12px;margin-top:18px;">Mandame — respaldo automático, no responder.</p>
    </div>`;
}

async function avisar({ ok, asunto, html, adjuntos }) {
  if (!CORREO || !correoConfigurado()) {
    console.log(`[correo no configurado] ${asunto}`);
    return;
  }
  await enviarCorreo({ para: CORREO, asunto, html, adjuntos });
  console.log(`Correo enviado a ${CORREO}: ${asunto}`);
}

// ---------- principal ----------
async function principal() {
  const fallo = argumento('fallo');
  if (fallo) {
    const logArchivo = argumento('log');
    const log = logArchivo && fs.existsSync(logArchivo) ? fs.readFileSync(logArchivo, 'utf8').split('\n').slice(-25).join('\n') : '';
    await avisar({
      ok: false,
      asunto: `❌ Respaldo Mandame FALLÓ — ${hoy}`,
      html: htmlCorreo({
        ok: false, titulo: 'El respaldo de esta noche falló',
        filas: [['Motivo', escapar(fallo)], ['Disco libre', escapar(cmd("df -h / | awk 'NR==2{print $4}'") || '—')]],
        nota: 'No se generó un respaldo nuevo. Los respaldos anteriores siguen en el servidor y en Drive. Revisar en el servidor: <code>tail -n 50 ~/respaldos/respaldo.log</code>',
        log
      })
    });
    return 0;
  }

  const base = argumento('base');
  const carpetaArchivos = argumento('archivos');
  const destino = argumento('destino') || path.join(os.homedir(), 'respaldos');
  if (!base || !fs.existsSync(base)) throw new Error('No encuentro el archivo de la base: ' + base);

  const resumen = [
    ['Base de datos', `${path.basename(base)} (${tamano(fs.statSync(base).size)})`],
    ['Copia local', `${destino} · se conservan las últimas 14`]
  ];
  const problemas = [];
  let linkCarpeta = null;
  let tarTemporal = null;

  // Archivos subidos: comprimidos cada N días para no llenar el Drive.
  const diaActual = Math.floor(ahora.getTime() / 86400000);
  const tocaArchivos = carpetaArchivos && fs.existsSync(carpetaArchivos) && diaActual % ARCHIVOS_CADA_DIAS === 0;
  if (tocaArchivos) {
    tarTemporal = path.join(destino, `archivos_${sello}.tar.gz`);
    execSync(`tar -czf "${tarTemporal}" -C "${carpetaArchivos}" .`, { timeout: 30 * 60 * 1000 });
    resumen.push(['Archivos subidos', `${path.basename(tarTemporal)} (${tamano(fs.statSync(tarTemporal).size)})`]);
  } else {
    resumen.push(['Archivos subidos', `copia local hecha; a Drive se suben cada ${ARCHIVOS_CADA_DIAS} días`]);
  }

  const ficha = await recolectar();
  resumen.push(['Ficha del servidor', 'PDF adjunto a este correo y en Drive']);
  const pdf = await generarPDF(ficha, resumen);
  const rutaPdf = path.join(destino, `Ficha-servidor_${sello}.pdf`);
  fs.mkdirSync(path.join(destino, 'fichas'), { recursive: true });
  fs.writeFileSync(rutaPdf, pdf);

  const drive = obtenerDrive();
  if (!drive) {
    problemas.push('Google Drive no está configurado en el .env: el respaldo quedó solo en el servidor.');
  } else {
    try {
      const raiz = await buscarOCrearCarpeta(drive, 'Respaldos', 'root');
      const carpeta = await buscarOCrearCarpeta(drive, sello, raiz);
      linkCarpeta = `https://drive.google.com/drive/folders/${carpeta}`;
      await subirArchivo(drive, base, path.basename(base), 'application/gzip', carpeta);
      if (tarTemporal) {
        if (fs.statSync(tarTemporal).size / 1048576 > ARCHIVOS_MAX_MB) {
          problemas.push(`Los archivos pesan más de ${ARCHIVOS_MAX_MB} MB: no se subieron a Drive (sí quedaron en el servidor).`);
        } else {
          await subirArchivo(drive, tarTemporal, path.basename(tarTemporal), 'application/gzip', carpeta);
        }
      }
      await subirArchivo(drive, rutaPdf, path.basename(rutaPdf), 'application/pdf', carpeta);
      const enPapelera = await limpiarDrive(drive, raiz);
      resumen.push(['Google Drive', `Respaldos/${sello}${enPapelera ? ` · ${enPapelera} respaldo(s) viejo(s) a la papelera` : ''}`]);
    } catch (err) {
      problemas.push('No se pudo subir a Google Drive: ' + err.message);
    }
  }

  if (tarTemporal) fs.rmSync(tarTemporal, { force: true });
  // La ficha local se mueve a fichas/ y se conservan las últimas 14.
  fs.renameSync(rutaPdf, path.join(destino, 'fichas', path.basename(rutaPdf)));
  fs.readdirSync(path.join(destino, 'fichas')).sort().slice(0, -14)
    .forEach((f) => fs.rmSync(path.join(destino, 'fichas', f), { force: true }));

  const ok = problemas.length === 0;
  const disco = cmd("df -h / | awk 'NR==2{print $4\" libres de \"$2}'") || '—';
  await avisar({
    ok,
    asunto: ok
      ? `✅ Respaldo Mandame exitoso — ${hoy}`
      : `⚠️ Respaldo Mandame con avisos — ${hoy}`,
    html: htmlCorreo({
      ok,
      titulo: ok ? 'El respaldo de esta noche se hizo bien' : 'El respaldo se hizo, pero con avisos',
      filas: [
        ...resumen.map(([k, v]) => [k, escapar(v)]),
        ['Carpeta en Drive', linkCarpeta ? `<a href="${linkCarpeta}">Abrir en Google Drive</a>` : '—'],
        ['Disco del servidor', escapar(disco)]
      ],
      nota: ok ? null : `<strong>Avisos:</strong><br>${problemas.map(escapar).join('<br>')}`
    }),
    adjuntos: [{ filename: `Ficha-servidor_${sello}.pdf`, content: pdf }]
  });
  return ok ? 0 : 1;
}

let codigo = 1;
try {
  codigo = await principal();
} catch (err) {
  console.error('Error en respaldo-drive:', err.message);
  try {
    await avisar({
      ok: false,
      asunto: `❌ Respaldo Mandame FALLÓ — ${hoy}`,
      html: htmlCorreo({ ok: false, titulo: 'Falló la subida del respaldo', filas: [['Motivo', escapar(err.message)]], nota: 'La copia local en el servidor sí se hizo. Revisar: <code>tail -n 50 ~/respaldos/respaldo.log</code>' })
    });
  } catch (e) {
    console.error('Tampoco se pudo enviar el correo de aviso:', e.message);
  }
} finally {
  await pool.end().catch(() => {});
}
process.exit(codigo);
