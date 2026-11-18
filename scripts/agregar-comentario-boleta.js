import { pool } from '../src/config/db.js';

// Comentario opcional de la boleta ("4 horas", "plaza fija"...), para verlo
// en Revisión de boletas y en su PDF. Columna nueva que acepta vacío: la
// versión anterior del backend la ignora, así que se puede correr antes de
// publicar. Se puede correr más de una vez.
const [[{ existe }]] = await pool.query(
  `SELECT COUNT(*) AS existe FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'boleta_motorista' AND COLUMN_NAME = 'comentario'`
);
if (existe) {
  console.log('La columna comentario ya existe: no hay nada que hacer.');
} else {
  await pool.query('ALTER TABLE boleta_motorista ADD COLUMN comentario VARCHAR(60) NULL AFTER archivo_local');
  console.log('OK: columna comentario agregada a boleta_motorista.');
}
await pool.end();
