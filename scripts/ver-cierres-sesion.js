// Muestra los cierres de sesión anotados en la bitácora (logs/AAAA-MM-DD.log),
// en hora de Guatemala, para responder "¿por qué me sacó el sistema?".
//
// Uso (en el servidor, dentro de /var/www/mandame-backend):
//   node scripts/ver-cierres-sesion.js                 últimos 3 días, todos
//   node scripts/ver-cierres-sesion.js juanp           solo ese usuario
//   node scripts/ver-cierres-sesion.js juanp --dias 7  ese usuario, 7 días
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const iDias = args.indexOf('--dias');
const dias = iDias >= 0 ? Math.max(1, Number(args[iDias + 1]) || 3) : 3;
const usuario = args.filter((a, i) => !a.startsWith('--') && (iDias < 0 || i !== iDias + 1))[0]?.toLowerCase();

const EVENTOS = {
  'sesión cerrada por inactividad': 'Inactividad',
  'cierre de sesión': 'Tocó "Cerrar sesión"',
  'uso de sesión ya cerrada': 'Usó una sesión ya cerrada'
};

const dir = path.resolve(process.cwd(), 'logs');
const archivos = [];
for (let i = dias; i >= 0; i--) {
  const f = path.join(dir, `${new Date(Date.now() - i * 86400000).toISOString().slice(0, 10)}.log`);
  if (fs.existsSync(f)) archivos.push(f);
}

const hora = new Intl.DateTimeFormat('es-GT', {
  timeZone: 'America/Guatemala', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
});
const limite = Date.now() - dias * 86400000;
const filas = [];

for (const f of archivos) {
  for (const linea of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!linea.includes('sesión')) continue;
    let r;
    try { r = JSON.parse(linea); } catch { continue; }
    if (r.nivel !== 'AUDIT' || !EVENTOS[r.mensaje]) continue;
    if (new Date(r.fecha).getTime() < limite) continue;
    if (usuario && String(r.usuario).toLowerCase() !== usuario) continue;

    let detalle = '';
    if (r.mensaje === 'sesión cerrada por inactividad') {
      detalle = `${r.minutosSinActividad ?? '?'} min sin usar (límite ${r.limiteMinutos} min) · ` +
        (r.origen === 'pantalla' ? 'con el sistema abierto' : 'al volver a abrirlo');
    } else if (r.mensaje === 'uso de sesión ya cerrada') {
      detalle = `cerrada hace ${r.minutosDesdeCierre} min por ${r.cerradaPor === 'salir' ? '"Cerrar sesión"' : 'inactividad'} (otra pestaña o equipo)`;
    }
    filas.push([hora.format(new Date(r.fecha)), r.usuario, (r.roles || []).join(', '), EVENTOS[r.mensaje], detalle, r.ip || '']);
  }
}

if (!filas.length) {
  console.log(`Sin cierres de sesión anotados en los últimos ${dias} días${usuario ? ` para ${usuario}` : ''}.`);
} else {
  const titulos = ['Fecha y hora', 'Usuario', 'Rol', 'Qué pasó', 'Detalle', 'IP'];
  const anchos = titulos.map((t, i) => Math.max(t.length, ...filas.map((f) => String(f[i]).length)));
  const imprimir = (f) => console.log(f.map((c, i) => String(c).padEnd(anchos[i])).join('  '));
  imprimir(titulos);
  imprimir(anchos.map((a) => '-'.repeat(a)));
  filas.forEach(imprimir);
  console.log(`\n${filas.length} registro(s) en los últimos ${dias} días.`);
}
