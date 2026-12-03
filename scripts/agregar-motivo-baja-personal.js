import { pool } from '../src/config/db.js';

// Motivo, fecha y usuario de la baja de personal. Columnas nuevas que
// aceptan vacío: la versión anterior del backend las ignora, así que se
// puede correr antes de publicar. Se puede correr más de una vez.
//
// Además completa fecha y motivo de las personas que ya estaban de baja
// (antes no se guardaban): ver el bloque final.
const COLUMNAS = [
  ['motivo_baja', "ENUM('RENUNCIA','DESPIDO','ABANDONO') NULL AFTER estado"],
  ['fecha_baja', 'DATETIME NULL AFTER motivo_baja'],
  ['baja_usuario_id', 'INT NULL AFTER fecha_baja']
];

// persona_id -> fecha y hora (Guatemala) en que se dio de baja, según nginx.
const BAJAS_RECUPERADAS = {
  236: '2026-11-18 08:20:48', 237: '2026-11-18 08:20:56', 216: '2026-11-18 08:21:14',
  200: '2026-11-18 08:21:17', 260: '2026-11-18 08:23:28', 400: '2026-11-18 08:38:49',
  642: '2026-11-22 09:26:02', 531: '2026-11-22 09:26:07', 500: '2026-11-22 09:26:17',
  570: '2026-11-22 09:26:27', 767: '2026-11-22 09:26:33', 536: '2026-11-23 12:19:36',
  546: '2026-11-30 12:31:36', 168: '2026-12-01 23:06:55', 349: '2026-12-02 00:12:10',
  255: '2026-12-02 00:12:28', 173: '2026-12-02 00:12:37', 350: '2026-12-02 00:12:54',
  185: '2026-12-02 00:13:47', 240: '2026-12-02 00:14:53'
};

for (const [columna, definicion] of COLUMNAS) {
  const [[{ existe }]] = await pool.query(
    `SELECT COUNT(*) AS existe FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'persona' AND COLUMN_NAME = ?`,
    [columna]
  );
  if (existe) {
    console.log(`La columna ${columna} ya existe.`);
  } else {
    await pool.query(`ALTER TABLE persona ADD COLUMN ${columna} ${definicion}`);
    console.log(`OK: columna ${columna} agregada.`);
  }
}

// 1) Bajas con fecha exacta (registros del servidor) y 2) el resto con la
// fecha de su último movimiento en el sistema (turnos, asistencia, cierres,
// documentos, acceso o fecha de registro). Motivo: Renuncia por ahora; se
// puede corregir desde Editar. Cada caso queda en la bitácora con su origen.
const ULTIMA_ACTIVIDAD = `GREATEST(
    COALESCE((SELECT MAX(am.fecha_hora) FROM asignacion a JOIN asistencia_marca am ON am.asignacion_id = a.asignacion_id WHERE a.motorista_id = p.persona_id), '1000-01-01'),
    COALESCE((SELECT MAX(a.fecha_crea) FROM asignacion a WHERE a.motorista_id = p.persona_id), '1000-01-01'),
    COALESCE((SELECT MAX(r.fecha_autoriza) FROM reparto r JOIN asignacion a ON a.asignacion_id = r.asignacion_id WHERE a.motorista_id = p.persona_id), '1000-01-01'),
    COALESCE((SELECT MAX(d.fecha_subida) FROM persona_documento d WHERE d.persona_id = p.persona_id), '1000-01-01'),
    COALESCE((SELECT MAX(u.ultimo_acceso) FROM usuario u WHERE u.persona_id = p.persona_id), '1000-01-01'),
    COALESCE(p.fecha_crea, '1000-01-01'))`;

const [pendientes] = await pool.query(
  `SELECT p.persona_id AS id, ${ULTIMA_ACTIVIDAD} AS ultima
     FROM persona p WHERE p.estado = 'I' AND p.fecha_baja IS NULL`
);

const conn = await pool.getConnection();
let exactas = 0, aproximadas = 0;
try {
  await conn.beginTransaction();
  for (const { id, ultima } of pendientes) {
    const exacta = BAJAS_RECUPERADAS[id];
    const fecha = exacta || (String(ultima).startsWith('1000-') ? null : ultima);
    const origen = exacta ? 'fecha exacta de los registros del servidor' : 'fecha aproximada: último movimiento registrado en el sistema';
    await conn.query(
      `UPDATE persona
          SET fecha_baja = ?, motivo_baja = COALESCE(motivo_baja, 'RENUNCIA'),
              fecha_fin_labores = COALESCE(fecha_fin_labores, DATE(?))
        WHERE persona_id = ? AND estado = 'I' AND fecha_baja IS NULL`,
      [fecha, fecha, id]
    );
    await conn.query(
      `INSERT INTO auditoria (tabla, registro_id, accion, usuario_id, valores_antes, valores_despues, fecha)
       VALUES ('persona', ?, 'UPDATE', NULL, ?, ?, COALESCE(?, NOW()))`,
      [id, JSON.stringify({ estado: 'A' }),
        JSON.stringify({ estado: 'I', motivo_baja: 'RENUNCIA', fecha_baja: fecha, origen }), fecha]
    );
    exacta ? exactas++ : aproximadas++;
  }
  // Los que ya tenían fecha pero no motivo (no debería haber, por si acaso).
  await conn.query(`UPDATE persona SET motivo_baja = 'RENUNCIA' WHERE estado = 'I' AND motivo_baja IS NULL`);
  await conn.commit();
} catch (err) {
  await conn.rollback();
  throw err;
} finally {
  conn.release();
}
console.log(`Bajas actualizadas: ${exactas + aproximadas} (fecha exacta: ${exactas}, fecha aproximada: ${aproximadas}). Motivo: Renuncia.`);
await pool.end();
