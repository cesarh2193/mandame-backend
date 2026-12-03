import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import ExcelJS from 'exceljs';
import { pool } from '../config/db.js';
import { authenticate, esAdministrador, tieneAccesoSucursal, requireRole, veTodoElPersonal } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { personaConsultable, puedeVerDatosSensibles, ocultarSensibles } from '../services/alcance.service.js';
import { UPLOADS_DIR } from './personal.routes.js';
import { TIPOS_DOCUMENTO_PERSONAL } from '../config/documentosPersonal.js';
import { UPLOADS_BOLETAS_DIR } from '../config/uploadsBoleta.js';

const LOGO_MANDAME_PATH = path.resolve(process.cwd(), '../mandame-frontend/src/assets/logo-mandame.png');

const router = Router();
router.use(authenticate);

function normalizarMotoristaIds(motoristaIds) {
  if (!motoristaIds) return [];
  if (Array.isArray(motoristaIds)) {
    return motoristaIds.map((id) => Number(id)).filter((id) => !Number.isNaN(id));
  }

  return String(motoristaIds)
    .split(',')
    .map((item) => Number(item.trim()))
    .filter((id) => !Number.isNaN(id));
}

function construirCondicionesBoleta(req, fecha, sucursalId, motoristaIds) {
  const condiciones = ['r.fecha = ?', "r.estado = 'AUTORIZADO'"];
  const params = [fecha];

  if (sucursalId) {
    condiciones.push('a.sucursal_id = ?');
    params.push(Number(sucursalId));
  } else if (!esAdministrador(req)) {
    condiciones.push('a.sucursal_id IN (?)');
    params.push(req.user.sucursalIds?.length ? req.user.sucursalIds : [0]);
  }

  const ids = normalizarMotoristaIds(motoristaIds);
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(', ');
    condiciones.push(`a.motorista_id IN (${placeholders})`);
    params.push(...ids);
  }

  return { condiciones, params };
}

export async function obtenerFilasBoleta(req, fecha, sucursalId, motoristaIds) {
  const { condiciones, params } = construirCondicionesBoleta(req, fecha, sucursalId, motoristaIds);

  const [rows] = await pool.query(
    `SELECT a.motorista_id AS motoristaId, p.codigo_interno AS codigo, CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            m.placa, s.nombre AS sucursal, r.fecha, r.cantidad_entregas AS cantidadRepartos,
            r.observacion, t.descripcion AS tarifa,
            TIME_FORMAT(ing.fecha_hora, '%H:%i') AS horaIngreso,
            TIME_FORMAT(sal.fecha_hora, '%H:%i') AS horaSalida,
            TIMESTAMPDIFF(MINUTE, ing.fecha_hora, sal.fecha_hora) AS minutosTrabajados
     FROM reparto r
     JOIN asignacion a ON a.asignacion_id = r.asignacion_id
     JOIN motorista m ON m.persona_id = a.motorista_id
     JOIN persona p ON p.persona_id = m.persona_id
     JOIN sucursal s ON s.sucursal_id = a.sucursal_id
     LEFT JOIN tarifa t ON t.tarifa_id = r.tarifa_id
     LEFT JOIN asistencia_marca ing ON ing.asignacion_id = a.asignacion_id
       AND ing.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
       AND DATE(ing.fecha_hora) = r.fecha
     LEFT JOIN asistencia_marca sal ON sal.asignacion_id = a.asignacion_id
       AND sal.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'SALIDA')
       AND DATE(sal.fecha_hora) = r.fecha
     WHERE ${condiciones.join(' AND ')}
     ORDER BY s.nombre, p.nombres`,
    params
  );
  return rows;
}

// Igual que obtenerFilasBoleta, pero por rango de fechas (fechaInicio a
// fechaFin, inclusive) en vez de un solo día — la usa "Asistencia
// general" para poder consultar varios días de una vez. Se mantiene
// aparte de obtenerFilasBoleta (que sí sigue usando un único día) para
// no cambiarle el contrato a quien ya la usa (Boleta.jsx, revisión de
// boletas).
export async function obtenerFilasAsistenciaGeneral(req, fechaInicio, fechaFin, sucursalId) {
  const condiciones = ['r.fecha BETWEEN ? AND ?', "r.estado = 'AUTORIZADO'"];
  const params = [fechaInicio, fechaFin];

  if (sucursalId) {
    condiciones.push('a.sucursal_id = ?');
    params.push(Number(sucursalId));
  } else if (!esAdministrador(req)) {
    condiciones.push('a.sucursal_id IN (?)');
    params.push(req.user.sucursalIds?.length ? req.user.sucursalIds : [0]);
  }

  const [rows] = await pool.query(
    `SELECT a.motorista_id AS motoristaId, p.codigo_interno AS codigo, CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            m.placa, s.nombre AS sucursal, r.fecha, r.cantidad_entregas AS cantidadRepartos,
            r.observacion, t.descripcion AS tarifa,
            TIME_FORMAT(ing.fecha_hora, '%H:%i') AS horaIngreso,
            TIME_FORMAT(sal.fecha_hora, '%H:%i') AS horaSalida,
            TIMESTAMPDIFF(MINUTE, ing.fecha_hora, sal.fecha_hora) AS minutosTrabajados
     FROM reparto r
     JOIN asignacion a ON a.asignacion_id = r.asignacion_id
     JOIN motorista m ON m.persona_id = a.motorista_id
     JOIN persona p ON p.persona_id = m.persona_id
     JOIN sucursal s ON s.sucursal_id = a.sucursal_id
     LEFT JOIN tarifa t ON t.tarifa_id = r.tarifa_id
     LEFT JOIN asistencia_marca ing ON ing.asignacion_id = a.asignacion_id
       AND ing.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
       AND DATE(ing.fecha_hora) = r.fecha
     LEFT JOIN asistencia_marca sal ON sal.asignacion_id = a.asignacion_id
       AND sal.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'SALIDA')
       AND DATE(sal.fecha_hora) = r.fecha
     WHERE ${condiciones.join(' AND ')}
     ORDER BY r.fecha, s.nombre, p.nombres`,
    params
  );
  return rows;
}

export async function obtenerMotoristasBoleta(req, fecha, sucursalId) {
  const condiciones = ['r.fecha = ?', "r.estado = 'AUTORIZADO'"];
  const params = [fecha];

  if (sucursalId) {
    condiciones.push('a.sucursal_id = ?');
    params.push(Number(sucursalId));
  } else if (!esAdministrador(req)) {
    condiciones.push('a.sucursal_id IN (?)');
    params.push(req.user.sucursalIds?.length ? req.user.sucursalIds : [0]);
  }

  const [rows] = await pool.query(
    `SELECT a.motorista_id AS motoristaId,
            p.codigo_interno AS codigo,
            CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            COUNT(*) AS repartos,
            MIN(TIME_FORMAT(ing.fecha_hora, '%H:%i')) AS horaInicio,
            MAX(TIME_FORMAT(sal.fecha_hora, '%H:%i')) AS horaFinal,
            TIMESTAMPDIFF(MINUTE, MIN(ing.fecha_hora), MAX(sal.fecha_hora)) AS minutosTrabajados
     FROM reparto r
     JOIN asignacion a ON a.asignacion_id = r.asignacion_id
     JOIN motorista m ON m.persona_id = a.motorista_id
     JOIN persona p ON p.persona_id = m.persona_id
     LEFT JOIN asistencia_marca ing ON ing.asignacion_id = a.asignacion_id
       AND ing.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
       AND DATE(ing.fecha_hora) = r.fecha
     LEFT JOIN asistencia_marca sal ON sal.asignacion_id = a.asignacion_id
       AND sal.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'SALIDA')
       AND DATE(sal.fecha_hora) = r.fecha
     WHERE ${condiciones.join(' AND ')}
     GROUP BY a.motorista_id, p.codigo_interno, p.nombres, p.apellidos
     ORDER BY p.nombres`,
    params
  );
  return rows;
}

async function obtenerMotoristasAsistencia(req, sucursalId) {
  const condiciones = ["p.estado = 'A'"];
  const params = [];

  if (sucursalId) {
    condiciones.push('p.sucursal_base_id = ?');
    params.push(Number(sucursalId));
  } else if (!esAdministrador(req)) {
    condiciones.push('p.sucursal_base_id IN (?)');
    params.push(req.user.sucursalIds?.length ? req.user.sucursalIds : [0]);
  }

  const [rows] = await pool.query(
    `SELECT m.persona_id AS motoristaId,
            CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            p.codigo_interno AS codigo
     FROM motorista m
     JOIN persona p ON p.persona_id = m.persona_id
     WHERE ${condiciones.join(' AND ')}
     ORDER BY p.nombres, p.apellidos`,
    params
  );
  return rows;
}

const DIAS_ES = {
  Monday: 'Lunes',
  Tuesday: 'Martes',
  Wednesday: 'Miércoles',
  Thursday: 'Jueves',
  Friday: 'Viernes',
  Saturday: 'Sábado',
  Sunday: 'Domingo'
};

async function obtenerAsistenciaReporte(req, motoristaId, fechaInicio, fechaFin) {
  const [rows] = await pool.query(
    `SELECT e.fecha AS fecha,
            DAYNAME(e.fecha) AS dia,
            TIME_FORMAT(e.horaEntrada, '%H:%i') AS horaEntrada,
            TIME_FORMAT(s.horaSalida, '%H:%i') AS horaSalida,
            TIMESTAMPDIFF(HOUR, e.horaEntrada, s.horaSalida) AS totalHoras,
            (SELECT COUNT(*) FROM reparto r WHERE r.asignacion_id = a.asignacion_id AND r.fecha = e.fecha) AS repartos,
            CONCAT(pu.nombres, ' ', pu.apellidos) AS controlador
     FROM asignacion a
     JOIN (
       SELECT asignacion_id, DATE(fecha_hora) AS fecha, MIN(fecha_hora) AS horaEntrada
       FROM asistencia_marca
       WHERE tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
       GROUP BY asignacion_id, DATE(fecha_hora)
     ) e ON e.asignacion_id = a.asignacion_id
     LEFT JOIN (
       SELECT asignacion_id, DATE(fecha_hora) AS fecha, MAX(fecha_hora) AS horaSalida
       FROM asistencia_marca
       WHERE tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'SALIDA')
       GROUP BY asignacion_id, DATE(fecha_hora)
     ) s ON s.asignacion_id = e.asignacion_id AND s.fecha = e.fecha
     LEFT JOIN asistencia_marca sm ON sm.marca_id = (
       SELECT MAX(am2.marca_id) FROM asistencia_marca am2
       WHERE am2.asignacion_id = s.asignacion_id AND am2.fecha_hora = s.horaSalida
     )
     LEFT JOIN usuario u ON u.usuario_id = sm.usuario_registro_id
     LEFT JOIN persona pu ON pu.persona_id = u.persona_id
     WHERE a.motorista_id = ?
       AND e.fecha BETWEEN ? AND ?
     ORDER BY e.fecha`,
    [motoristaId, fechaInicio, fechaFin]
  );
  return rows.map((fila) => ({ ...fila, dia: DIAS_ES[fila.dia] || fila.dia, controlador: fila.controlador || null }));
}

const MESES_ES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];

function calcularSemanaISO(fechaStr) {
  const fecha = new Date(`${fechaStr}T00:00:00`);
  const objetivo = new Date(fecha.valueOf());
  const diaSemana = (fecha.getDay() + 6) % 7;
  objetivo.setDate(objetivo.getDate() - diaSemana + 3);
  const primerJueves = new Date(objetivo.getFullYear(), 0, 4);
  const diff = objetivo - primerJueves;
  return 1 + Math.round(diff / (7 * 24 * 60 * 60 * 1000));
}

// Inverso de calcularSemanaISO: dado un año + número de semana ISO
// (lunes a domingo, la semana 1 es la que contiene el primer jueves del
// año), devuelve { lunes, domingo } en formato 'YYYY-MM-DD'. Usado por
// el Informe semanal para convertir "semana 38 de 2026" en un rango de
// fechas real.
function fechaAYMD(fecha) {
  return fecha.toISOString().slice(0, 10);
}
function semanaISOaFechas(anio, semana) {
  const enero4 = new Date(Date.UTC(anio, 0, 4));
  const diaSemanaEnero4 = (enero4.getUTCDay() + 6) % 7; // 0=lunes..6=domingo
  const lunesSemana1 = new Date(enero4);
  lunesSemana1.setUTCDate(enero4.getUTCDate() - diaSemanaEnero4);
  const lunes = new Date(lunesSemana1);
  lunes.setUTCDate(lunesSemana1.getUTCDate() + (semana - 1) * 7);
  const domingo = new Date(lunes);
  domingo.setUTCDate(lunes.getUTCDate() + 6);
  return { lunes: fechaAYMD(lunes), domingo: fechaAYMD(domingo) };
}

const DIAS_SEMANA = [
  { key: 'lu', nombre: 'LU' }, { key: 'ma', nombre: 'MA' }, { key: 'mi', nombre: 'MI' },
  { key: 'ju', nombre: 'JU' }, { key: 'vi', nombre: 'VI' }, { key: 'sa', nombre: 'SA' }, { key: 'do', nombre: 'DO' }
];

// Trae, para cada motorista con al menos un cierre de turno AUTORIZADO
// en la semana [lunes, domingo], sus datos + qué días trabajó + horas +
// el cálculo de pago (tarifa asignada cada día, capada a 8 horas/día —
// confirmado con el negocio: si trabajó más de 8 horas ese día solo se
// cuentan 8, si trabajó menos se cuenta lo real).
async function obtenerFilasInformeSemanal(req, anio, semana, sucursalId) {
  const { lunes, domingo } = semanaISOaFechas(anio, semana);

  const condiciones = [`r.estado = 'AUTORIZADO'`, 'r.fecha BETWEEN ? AND ?'];
  const params = [lunes, domingo];
  if (sucursalId) {
    condiciones.push('a.sucursal_id = ?');
    params.push(Number(sucursalId));
  } else if (!esAdministrador(req)) {
    condiciones.push('a.sucursal_id IN (?)');
    params.push(req.user.sucursalIds?.length ? req.user.sucursalIds : [0]);
  }

  const [filasDia] = await pool.query(
    `SELECT a.motorista_id AS motoristaId, a.sucursal_id AS sucursalId,
            s.codigo_cad AS codigoCad, s.nombre AS sucursal,
            p.codigo_interno AS codigo, CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            m.licencia, m.tipo_motorista AS tipoMotorista,
            r.fecha, r.observacion, t.valor AS tarifaValor,
            TIMESTAMPDIFF(MINUTE, ing.fecha_hora, sal.fecha_hora) AS minutosTrabajados
     FROM reparto r
     JOIN asignacion a ON a.asignacion_id = r.asignacion_id
     JOIN motorista m ON m.persona_id = a.motorista_id
     JOIN persona p ON p.persona_id = m.persona_id
     JOIN sucursal s ON s.sucursal_id = a.sucursal_id
     LEFT JOIN tarifa t ON t.tarifa_id = r.tarifa_id
     LEFT JOIN asistencia_marca ing ON ing.asignacion_id = a.asignacion_id
       AND ing.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
       AND DATE(ing.fecha_hora) = r.fecha
     LEFT JOIN asistencia_marca sal ON sal.asignacion_id = a.asignacion_id
       AND sal.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'SALIDA')
       AND DATE(sal.fecha_hora) = r.fecha
     WHERE ${condiciones.join(' AND ')}
     ORDER BY p.nombres, r.fecha`,
    params
  );

  // Agrupa por motorista+CAD (un motorista de "apoyo" en otro CAD esa
  // semana queda como una fila aparte, igual que en Boletas cierre).
  const porMotorista = new Map();
  for (const fila of filasDia) {
    const clave = `${fila.motoristaId}-${fila.sucursalId}`;
    if (!porMotorista.has(clave)) {
      porMotorista.set(clave, {
        motoristaId: fila.motoristaId, codigoCad: fila.codigoCad, sucursal: fila.sucursal,
        codigo: fila.codigo, nombre: fila.nombre, licencia: fila.licencia, tipoMotorista: fila.tipoMotorista,
        dias: { lu: false, ma: false, mi: false, ju: false, vi: false, sa: false, do: false },
        totalDiasLaborados: 0, totalHorasTrabajadas: 0, totalDiasSinIva: 0, ultimaTarifa: null,
        diasDescanso: []
      });
    }
    const grupo = porMotorista.get(clave);

    const fechaDia = new Date(`${fila.fecha}T00:00:00`);
    const indiceDia = (fechaDia.getDay() + 6) % 7; // 0=lunes..6=domingo
    grupo.dias[DIAS_SEMANA[indiceDia].key] = true;
    grupo.totalDiasLaborados += 1;

    // El día de descanso pagado (ver POST /asignaciones/descanso) crea
    // un reparto normal con 0 repartos y esta observación — se cuenta
    // igual que cualquier día trabajado para el pago, pero se deja
    // visible en "Comentarios" para que quede claro por qué ese día no
    // tiene entregas.
    if (fila.observacion?.toUpperCase().includes('DESCANSO')) {
      grupo.diasDescanso.push(DIAS_SEMANA[indiceDia].nombre);
    }

    const horasDia = fila.minutosTrabajados != null ? Math.min(fila.minutosTrabajados / 60, 8) : 0;
    grupo.totalHorasTrabajadas += horasDia;

    const tarifaValor = Number(fila.tarifaValor) || 0;
    grupo.totalDiasSinIva += tarifaValor;
    grupo.ultimaTarifa = tarifaValor; // se queda con la del día más reciente (van en orden por fecha)
  }

  return [...porMotorista.values()].map((g) => {
    const totalGeneralSinIva = g.totalDiasSinIva;
    const totalGeneralIva = totalGeneralSinIva * 0.12;
    return {
      ...g,
      tarifaSinIva: g.ultimaTarifa || 0,
      totalGeneralSinIva,
      totalGeneralIva,
      totalGeneral: totalGeneralSinIva + totalGeneralIva,
      tipoPlaza: g.tipoMotorista === 'TURNO' ? 'Turno FDS 8 horas' : 'Plaza fija',
      comentarios: g.diasDescanso.length ? `Descanso: ${g.diasDescanso.join(', ')}` : '',
      semana,
      rangoFecha: `${formatearFecha(lunes)} AL ${formatearFecha(domingo)}`
    };
  });
}

function dibujarReporteAsistenciaPDF(doc, datos, info, fechaInicio, fechaFin) {
  const ancho = doc.page.width - 80;
  const x = 40;
  const y0 = 40;

  // Encabezado: caja gris con título + logo, igual estilo que la boleta.
  doc.rect(x, y0, 260, 40).fillAndStroke('#EAEAEA', '#000000');
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(13)
    .text('REPORTE DE ASISTENCIA', x + 10, y0 + 14, { width: 240 });
  doc.image(LOGO_MANDAME_PATH, x + ancho - 150, y0 - 4, { width: 120 });

  const [anio, mes] = fechaInicio.split('-');
  const filasInfo = [
    ['NOMBRE', info.nombre || ''],
    ['DPI', info.dpi || ''],
    ['SEMANA', String(calcularSemanaISO(fechaInicio))],
    ['MES', MESES_ES[Number(mes) - 1] || ''],
    ['CAD', info.cad || '']
  ];

  let yInfo = y0 + 60;
  const xLabel = x;
  const anchoLabel = 120;
  const anchoValor = 430;
  const altoFila = 22;

  filasInfo.forEach(([label, valor]) => {
    doc.rect(xLabel, yInfo, anchoLabel, altoFila).stroke();
    doc.rect(xLabel + anchoLabel, yInfo, anchoValor, altoFila).stroke();
    doc.font('Helvetica-Bold').fontSize(9).text(label, xLabel + 6, yInfo + 6);
    doc.font('Helvetica').fontSize(9).text(String(valor), xLabel + anchoLabel + 6, yInfo + 6, { width: anchoValor - 12 });
    yInfo += altoFila;
  });

  const encabezado = [
    'FECHA', 'DIA', 'HORA ENTRADA', 'HORA SALIDA', 'TOTAL HORAS', 'REPARTOS', 'CONTROLADOR'
  ];

  const inicioY = yInfo + 20;
  let y = inicioY;

  encabezado.forEach((titulo, idx) => {
    const widths = [75, 60, 85, 85, 80, 70, 95];
    const cellX = x + encabezado.slice(0, idx).reduce((acc, _, i) => acc + widths[i], 0);
    doc.rect(cellX, y, widths[idx], 24).stroke();
    doc.font('Helvetica-Bold').fontSize(8).text(titulo, cellX + 4, y + 6, { width: widths[idx] - 8, align: 'center' });
  });

  y += 24;

  datos.forEach((fila) => {
    const row = [
      fila.fecha ? formatearFecha(fila.fecha) : '',
      fila.dia || '',
      fila.horaEntrada || '',
      fila.horaSalida || '',
      fila.totalHoras != null ? String(fila.totalHoras) : '',
      fila.repartos != null ? String(fila.repartos) : '',
      fila.controlador || ''
    ];

    const widths = [75, 60, 85, 85, 80, 70, 95];
    row.forEach((value, idx) => {
      const cellX = x + row.slice(0, idx).reduce((acc, _, i) => acc + widths[i], 0);
      doc.rect(cellX, y, widths[idx], 24).stroke();
      doc.font('Helvetica').fontSize(8).text(String(value), cellX + 4, y + 6, { width: widths[idx] - 8 });
    });
    y += 24;
  });
}

function formatearFecha(fecha) {
  const [anio, mes, dia] = String(fecha).slice(0, 10).split('-');
  return `${dia}/${mes}/${anio}`;
}

// Dibuja una boleta ("REPORTE DIARIO PERSONAL") a media carta, dentro
// de la mitad superior o inferior de la hoja (posicion 0 = arriba,
// 1 = abajo) — dos motoristas por hoja, con los datos reales de
// asistencia/cierre de turno ya llenos y solo el tipo de turno y el
// sello para completar a mano.
function dibujarBoletaNueva(doc, fila, posicion) {
  const anchoPagina = doc.page.width;
  const altoMitad = doc.page.height / 2;
  const y0 = posicion * altoMitad;
  const margenX = 40;
  const anchoUtil = anchoPagina - margenX * 2;
  const margenSuperior = 18;
  const altoBoleta = altoMitad - margenSuperior - 10;
  const yFinCuerpo = y0 + margenSuperior + altoBoleta;
  const yPie = yFinCuerpo - 24;

  doc.rect(margenX, y0 + margenSuperior, anchoUtil, altoBoleta).stroke();

  // Encabezado: logo, título y fecha, separados por una línea vertical.
  const yTop = y0 + margenSuperior;
  const xDivisorFecha = margenX + anchoUtil - 150;
  try {
    doc.image(LOGO_MANDAME_PATH, margenX + 8, yTop + 6, { width: 75 });
  } catch {
    // Si el logo no está disponible en el entorno de ejecución, se ignora.
  }
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(13)
    .text('REPORTE DIARIO PERSONAL', margenX + 90, yTop + 16, { width: xDivisorFecha - (margenX + 100) });

  doc.moveTo(xDivisorFecha, yTop).lineTo(xDivisorFecha, yTop + 44).stroke();
  doc.font('Helvetica-Bold').fontSize(9).text('FECHA:', xDivisorFecha + 12, yTop + 10);
  doc.font('Helvetica').fontSize(9).text(fila.fecha ? formatearFecha(fila.fecha) : '', xDivisorFecha + 55, yTop + 10);
  doc.moveTo(xDivisorFecha + 12, yTop + 24).lineTo(margenX + anchoUtil - 10, yTop + 24).stroke();

  doc.moveTo(margenX, yTop + 44).lineTo(margenX + anchoUtil, yTop + 44).stroke();

  // Columna izquierda: campos ya llenos con los datos reales.
  let y = yTop + 56;
  const xLabel = margenX + 15;
  const xValor = margenX + 145;
  const xLineaFin = margenX + 300;

  function campo(label, valor) {
    doc.font('Helvetica-Bold').fontSize(9).text(label, xLabel, y);
    if (valor != null && valor !== '') doc.font('Helvetica').fontSize(9).text(String(valor), xValor, y);
    doc.moveTo(xValor - 5, y + 12).lineTo(xLineaFin, y + 12).stroke();
    y += 17;
  }

  const horasTrabajadas = fila.minutosTrabajados != null ? (fila.minutosTrabajados / 60).toFixed(1) : '';

  campo('NOMBRE:', fila.nombre);
  campo('CÓDIGO:', fila.codigo);
  campo('CAD:', fila.sucursal);
  campo('CANTIDAD DE REPARTO:', fila.cantidadRepartos);
  campo('HORAS TRABAJADAS:', horasTrabajadas);
  campo('HORA INGRESO:', fila.horaIngreso);
  campo('HORA SALIDA:', fila.horaSalida);

  // OBSERVACIONES: máximo 5 renglones para escribir a mano, con un
  // margen amplio antes de la línea de firma (no se pega a ella).
  doc.font('Helvetica-Bold').fontSize(9).text('OBSERVACIONES:', xLabel, y);
  const yInicioObs = y + 14;
  const margenAntesFirma = 30;
  const numLineasObs = 5;
  const espaciadoObs = ((yPie - margenAntesFirma) - yInicioObs) / numLineasObs;
  let yObs = yInicioObs;
  for (let i = 0; i < numLineasObs; i++) {
    yObs += espaciadoObs;
    doc.moveTo(xLabel, yObs).lineTo(xLineaFin, yObs).stroke();
  }
  if (fila.observacion) {
    doc.font('Helvetica').fontSize(8).text(fila.observacion, xLabel, yInicioObs - 9, { width: xLineaFin - xLabel });
  }

  // Columna derecha: tipo de turno (marcado según las horas trabajadas)
  // y sello, que se sella a mano.
  const xDer = margenX + anchoUtil - 175;
  const anchoDer = 160;
  const yTurno = yTop + 56;

  const horasNum = fila.minutosTrabajados != null ? fila.minutosTrabajados / 60 : null;
  let turnoMarcado = null;
  if (horasNum != null) {
    if (Math.abs(horasNum - 4) <= 0.5) turnoMarcado = 'CUATRO';
    else if (Math.abs(horasNum - 8) <= 0.5) turnoMarcado = 'OCHO';
    else turnoMarcado = 'OTRO';
  }

  function casilla(x, yy, marcada) {
    doc.rect(x, yy, 10, 10).stroke();
    if (marcada) doc.font('Helvetica-Bold').fontSize(9).text('X', x + 1.5, yy - 1);
  }

  const altoTurno = 82;
  doc.rect(xDer, yTurno, anchoDer, altoTurno).stroke();
  doc.font('Helvetica-Bold').fontSize(9).text('TIPO DE TURNO', xDer + 10, yTurno + 8);

  let yOpcion = yTurno + 26;
  [{ label: '4 HORAS', tipo: 'CUATRO' }, { label: '8 HORAS', tipo: 'OCHO' }].forEach(({ label, tipo }) => {
    casilla(xDer + 12, yOpcion - 2, turnoMarcado === tipo);
    doc.font('Helvetica').fontSize(8).text(label, xDer + 28, yOpcion);
    yOpcion += 18;
  });
  casilla(xDer + 12, yOpcion - 2, turnoMarcado === 'OTRO');
  doc.font('Helvetica').fontSize(8).text('OTRO:', xDer + 28, yOpcion);
  doc.moveTo(xDer + 65, yOpcion + 7).lineTo(xDer + anchoDer - 10, yOpcion + 7).stroke();
  if (turnoMarcado === 'OTRO' && horasNum != null) {
    doc.font('Helvetica').fontSize(7).text(`${horasNum.toFixed(1)} h`, xDer + 68, yOpcion - 1);
  }

  // Recuadro de sello, un poco más abajo del bloque de turno, con la
  // etiqueta "SELLO" como pestaña en la esquina superior izquierda.
  const ySello = yTurno + altoTurno + 18;
  const altoSello = yPie - 12 - ySello;
  doc.rect(xDer, ySello, anchoDer, altoSello).stroke();
  doc.rect(xDer, ySello, 50, 15).fillAndStroke('#EAEAEA', '#000000');
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(8).text('SELLO', xDer + 8, ySello + 4);

  // Firmas al pie de la boleta.
  const anchoFirma = (anchoUtil - 50) / 2;
  const xFirma1 = margenX + 15;
  const xFirma2 = margenX + 35 + anchoFirma;

  doc.moveTo(xFirma1, yPie).lineTo(xFirma1 + anchoFirma, yPie).stroke();
  doc.font('Helvetica').fontSize(7)
    .text('NOMBRE, FIRMA Y CÓDIGO DE CONTROLADOR', xFirma1, yPie + 4, { width: anchoFirma, align: 'center' });

  doc.moveTo(xFirma2, yPie).lineTo(xFirma2 + anchoFirma, yPie).stroke();
  doc.font('Helvetica').fontSize(7)
    .text('FIRMA MOTORISTA', xFirma2, yPie + 4, { width: anchoFirma, align: 'center' });
}

// Dibuja una boleta dentro de la mitad superior o inferior de la hoja
// (posicion 0 = arriba, 1 = abajo) — así salen 2 motoristas por hoja.
function dibujarBoleta(doc, fila, posicion) {
  const anchoPagina = doc.page.width;
  const altoMitad = doc.page.height / 2;
  const y0 = posicion * altoMitad;
  const margenX = 40;
  const anchoUtil = anchoPagina - margenX * 2;
  const margenSuperior = 18;
  const altoBoleta = altoMitad - margenSuperior - 10;

  doc.rect(margenX, y0 + margenSuperior, anchoUtil, altoBoleta).stroke();

  // Encabezado: título
  doc.rect(margenX + 12, y0 + margenSuperior + 12, 230, 34).fillAndStroke('#EAEAEA', '#000000');
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(12)
    .text('REPORTE DIARIO DE PERSONAL', margenX + 20, y0 + margenSuperior + 24, { width: 215 });

  try {
    doc.image(LOGO_MANDAME_PATH, margenX + anchoUtil - 110, y0 + margenSuperior + 8, { width: 88 });
  } catch {
    // Si el logo no está disponible en el entorno de ejecución, se ignora para no romper la impresión.
  }

  // FECHA, arriba a la derecha
  const xFecha = margenX + anchoUtil - 210;
  const yFecha = y0 + margenSuperior + 55;
  doc.font('Helvetica-Bold').fontSize(9).text('FECHA', xFecha, yFecha);
  doc.font('Helvetica').fontSize(9).text(formatearFecha(fila.fecha), xFecha + 45, yFecha);
  doc.moveTo(xFecha + 42, yFecha + 11).lineTo(xFecha + 145, yFecha + 11).stroke();

  // Columna izquierda: campos con línea para llenar
  let y = y0 + margenSuperior + 60;
  const xLabel = margenX + 20;
  const xValor = margenX + 110;
  const xLineaFin = margenX + 285;

  function campo(label, valor) {
    doc.font('Helvetica-Bold').fontSize(9).text(label, xLabel, y);
    doc.font('Helvetica').fontSize(9).text(valor != null && valor !== '' ? String(valor) : '', xValor, y);
    doc.moveTo(xValor - 5, y + 11).lineTo(xLineaFin, y + 11).stroke();
    y += 15;
  }

  campo('NOMBRE', fila.nombre);
  campo('CODIGO', fila.codigo);
  campo('PLACA', fila.placa);
  campo('CAD', fila.sucursal);
  y += 5;
  campo('Cantidad Repartos', fila.cantidadRepartos);
  campo('Horas Trabajadas', fila.minutosTrabajados != null ? (fila.minutosTrabajados / 60).toFixed(1) : '');
  campo('Hora Ingreso', fila.horaIngreso);
  campo('Hora Salida', fila.horaSalida);
  campo('Hora Extra', '');

  // Columna derecha: casillas de tipo de consumo y de turno, en
  // blanco — se marcan a mano al momento de usar la boleta.
  const xCasillaLabel = margenX + anchoUtil - 200;
  const xCasilla = margenX + anchoUtil - 40;
  let yCasilla = y0 + margenSuperior + 85;
  ['Desayuno', 'Almuerzo', 'Cena'].forEach((label) => {
    doc.font('Helvetica').fontSize(9).text(label, xCasillaLabel, yCasilla);
    doc.rect(xCasilla, yCasilla - 2, 11, 11).stroke();
    yCasilla += 17;
  });

  yCasilla += 6;
  doc.font('Helvetica-Bold').fontSize(9).text('TURNO', xCasillaLabel, yCasilla);
  yCasilla += 15;
  ['Mixto', 'Corrido'].forEach((label) => {
    doc.font('Helvetica').fontSize(9).text(label, xCasillaLabel, yCasilla);
    doc.rect(xCasilla, yCasilla - 2, 11, 11).stroke();
    yCasilla += 17;
  });

  // Observaciones
  y += 8;
  doc.font('Helvetica-Bold').fontSize(9).text('Observaciones', xLabel, y);
  doc.font('Helvetica').fontSize(9).text(fila.observacion || '', xValor, y, { width: anchoUtil - 150 });
  doc.moveTo(xValor - 5, y + 11).lineTo(margenX + anchoUtil - 15, y + 11).stroke();

  // Firma + sello, al pie de la boleta
  const yPie = y0 + margenSuperior + altoBoleta - 40;
  doc.moveTo(xLabel, yPie).lineTo(xLabel + 210, yPie).stroke();
  doc.font('Helvetica').fontSize(9).text('Nombre, codigo, firma.', xLabel, yPie + 4);

  const anchoSello = 165;
  const xSello = margenX + anchoUtil - anchoSello - 15;
  doc.rect(xSello, yPie - 45, anchoSello, 55).stroke();
  doc.font('Helvetica').fontSize(9).text('Sello de Restaurante', xSello, yPie + 12, { width: anchoSello, align: 'center' });
}

// GET /api/informes/asistencia/motoristas?sucursalId=
router.get('/asistencia/motoristas', asyncHandler(async (req, res) => {
  const { sucursalId } = req.query;
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const motoristas = await obtenerMotoristasAsistencia(req, sucursalId);
  res.json(motoristas);
}));

// GET /api/informes/asistencia/preview?motoristaId=&fechaInicio=&fechaFin=
router.get('/asistencia/preview', asyncHandler(async (req, res) => {
  const { motoristaId, fechaInicio, fechaFin } = req.query;
  if (!motoristaId || !fechaInicio || !fechaFin) {
    return res.status(400).json({ error: 'Debes seleccionar un motorista y el rango de fechas.' });
  }
  if (!(await personaConsultable(req, motoristaId)).permitido) {
    return res.status(403).json({ error: 'No tienes acceso a este motorista.' });
  }

  const filas = await obtenerAsistenciaReporte(req, motoristaId, fechaInicio, fechaFin);
  res.json(filas);
}));

// GET /api/informes/asistencia?motoristaId=&fechaInicio=&fechaFin=
router.get('/asistencia', asyncHandler(async (req, res) => {
  const { motoristaId, fechaInicio, fechaFin } = req.query;
  if (!motoristaId || !fechaInicio || !fechaFin) {
    return res.status(400).json({ error: 'Debes seleccionar un motorista y el rango de fechas.' });
  }
  if (!(await personaConsultable(req, motoristaId)).permitido) {
    return res.status(403).json({ error: 'No tienes acceso a este motorista.' });
  }

  const [infoMotorista] = await pool.query(
    `SELECT CONCAT(p.nombres,' ',p.apellidos) AS nombre, p.dpi AS dpi, s.codigo_cad AS cad
     FROM motorista m
     JOIN persona p ON p.persona_id = m.persona_id
     LEFT JOIN sucursal s ON s.sucursal_id = p.sucursal_base_id
     WHERE m.persona_id = ?`,
    [motoristaId]
  );

  const filas = await obtenerAsistenciaReporte(req, motoristaId, fechaInicio, fechaFin);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="informe-asistencia-${fechaInicio}-${fechaFin}.pdf"`);

  const doc = new PDFDocument({ margin: 0, size: 'LETTER' });
  doc.pipe(res);

  const info = infoMotorista[0] || {};
  if (filas.length === 0) {
    doc.font('Helvetica').fontSize(13).text('No hay datos de asistencia para el rango solicitado.', 40, 40, { width: doc.page.width - 80 });
  } else {
    dibujarReporteAsistenciaPDF(doc, filas, info, fechaInicio, fechaFin);
  }

  doc.end();
}));

// GET /api/informes/boleta/motoristas?fecha=&sucursalId=
router.get('/boleta/motoristas', asyncHandler(async (req, res) => {
  const { fecha, sucursalId } = req.query;
  if (!fecha) {
    return res.status(400).json({ error: 'La fecha es requerida.' });
  }
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const motoristas = await obtenerMotoristasBoleta(req, fecha, sucursalId);
  res.json(motoristas);
}));

// GET /api/informes/boleta?fecha=&sucursalId=&motoristaIds=1,2,3
// Genera un PDF con la boleta de cada motorista que tuvo asistencia
// y cierre de turno en esa fecha (solo aparecen los que ya cerraron
// turno — sin cierre no hay "reparto", y sin reparto no hay boleta),
// dos por hoja. Sin sucursalId trae todas las CAD a las que el
// usuario tiene acceso.
router.get('/boleta', asyncHandler(async (req, res) => {
  const { fecha, sucursalId, motoristaIds, motoristaId } = req.query;
  if (!fecha) {
    return res.status(400).json({ error: 'La fecha es requerida.' });
  }
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const filas = await obtenerFilasBoleta(req, fecha, sucursalId, motoristaIds || motoristaId);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="boletas-${fecha}.pdf"`);

  const doc = new PDFDocument({ margin: 0, size: 'LETTER' });
  doc.pipe(res);

  if (filas.length === 0) {
    doc.font('Helvetica').fontSize(13).text(
      'No hay motoristas con asistencia y cierre de turno registrado para esta fecha.',
      40, 40, { width: doc.page.width - 80 }
    );
  } else {
    filas.forEach((fila, i) => {
      const posicion = i % 2;
      if (i > 0 && posicion === 0) doc.addPage();
      dibujarBoleta(doc, fila, posicion);
    });
  }

  doc.end();
}));

// GET /api/informes/boleta-nueva?fecha=&sucursalId=&motoristaIds=1,2,3
// Igual que /boleta (mismos motoristas con asistencia y cierre de turno
// autorizado), pero con el formato "Reporte diario personal" a media
// carta: nombre, placa, CAD, repartos, horas trabajadas y horas de
// ingreso/salida ya llenos; tipo de turno y sello quedan para
// completar a mano al momento de usar la boleta.
router.get('/boleta-nueva', asyncHandler(async (req, res) => {
  const { fecha, sucursalId, motoristaIds, motoristaId } = req.query;
  if (!fecha) {
    return res.status(400).json({ error: 'La fecha es requerida.' });
  }
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const filas = await obtenerFilasBoleta(req, fecha, sucursalId, motoristaIds || motoristaId);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="boletas-${fecha}.pdf"`);

  const doc = new PDFDocument({ margin: 0, size: 'LETTER' });
  doc.pipe(res);

  if (filas.length === 0) {
    doc.font('Helvetica').fontSize(13).text(
      'No hay motoristas con asistencia y cierre de turno registrado para esta fecha.',
      40, 40, { width: doc.page.width - 80 }
    );
  } else {
    filas.forEach((fila, i) => {
      const posicion = i % 2;
      if (i > 0 && posicion === 0) doc.addPage();
      dibujarBoletaNueva(doc, fila, posicion);
    });
  }

  doc.end();
}));

// GET /api/informes/revision-boletas?fecha=&sucursalId=
// Mismos motoristas y cantidad de repartos que "Boletas cierre"
// (obtenerFilasBoleta), cruzados con si ya se subió la boleta de cada
// uno ese día — para que un supervisor detecte de un vistazo a quién
// le falta subir la suya.
router.get('/revision-boletas', requireRole('Gerente', 'Supervisor', 'Digitador'), asyncHandler(async (req, res) => {
  const { fecha, sucursalId } = req.query;
  if (!fecha || !sucursalId) {
    return res.status(400).json({ error: 'La fecha y el CAD son requeridos.' });
  }
  if (!tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const filas = await obtenerFilasBoleta(req, fecha, sucursalId);
  const [boletas] = await pool.query(
    'SELECT motorista_id AS motoristaId, comentario FROM boleta_motorista WHERE fecha = ? AND sucursal_id = ?',
    [fecha, Number(sucursalId)]
  );
  const boletaPorMotorista = new Map(boletas.map((b) => [b.motoristaId, b]));

  res.json(filas.map((f) => ({
    motoristaId: f.motoristaId,
    codigo: f.codigo,
    nombre: f.nombre,
    fecha: f.fecha,
    cantidadRepartos: f.cantidadRepartos,
    tieneBoleta: boletaPorMotorista.has(f.motoristaId),
    comentario: boletaPorMotorista.get(f.motoristaId)?.comentario || ''
  })));
}));

// GET /api/informes/revision-boletas/pdf?fecha=&sucursalId=
// Mismos datos que el endpoint anterior, en una cuadrícula de 4 boletas
// por hoja (2x2) con la imagen y su etiqueta debajo.
router.get('/revision-boletas/pdf', requireRole('Gerente', 'Supervisor', 'Digitador'), asyncHandler(async (req, res) => {
  const { fecha, sucursalId } = req.query;
  if (!fecha || !sucursalId) {
    return res.status(400).json({ error: 'La fecha y el CAD son requeridos.' });
  }
  if (!tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const filas = await obtenerFilasBoleta(req, fecha, sucursalId);
  const [boletas] = await pool.query(
    'SELECT motorista_id AS motoristaId, archivo_local AS archivoLocal, comentario FROM boleta_motorista WHERE fecha = ? AND sucursal_id = ?',
    [fecha, Number(sucursalId)]
  );
  const archivoPorMotorista = new Map(boletas.map((b) => [b.motoristaId, b.archivoLocal]));
  const comentarioPorMotorista = new Map(boletas.map((b) => [b.motoristaId, b.comentario]));
  const [[sucursal]] = await pool.query('SELECT nombre FROM sucursal WHERE sucursal_id = ?', [Number(sucursalId)]);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="revision-boletas-${fecha}.pdf"`);

  const doc = new PDFDocument({ margin: 40 });
  doc.pipe(res);

  const margenX = 40;
  const margenY = 40;
  const anchoUtil = doc.page.width - margenX * 2;

  // Encabezado (solo en la primera página, igual que el resto de
  // informes en PDF): logo, título, CAD/fecha y fecha de generación.
  try { doc.image(LOGO_MANDAME_PATH, margenX, margenY, { width: 90 }); } catch { /* logo no disponible en este entorno */ }
  doc.font('Helvetica-Bold').fontSize(15).fillColor('#000').text('Revisión de boletas', margenX + 100, margenY + 4);
  doc.font('Helvetica').fontSize(10).fillColor('#444')
    .text(`CAD: ${sucursal?.nombre || sucursalId}    Fecha: ${formatearFecha(fecha)}`, margenX + 100, margenY + 24);
  doc.font('Helvetica').fontSize(8.5).fillColor('#999')
    .text(`Generado: ${new Date().toLocaleString('es-GT')}`, margenX + 100, margenY + 40);
  doc.fillColor('#000');
  doc.moveTo(margenX, margenY + 66).lineTo(margenX + anchoUtil, margenY + 66).strokeColor('#CCCCCC').stroke();
  doc.strokeColor('#000');

  const areaY = margenY + 78;

  if (filas.length === 0) {
    doc.font('Helvetica').fontSize(13).text(
      'No hay motoristas con cierre de turno registrado para esta fecha.',
      margenX, areaY, { width: anchoUtil }
    );
  } else {
    const altoUtil = doc.page.height - areaY - margenY;
    const colAncho = anchoUtil / 2;
    const filaAlto = altoUtil / 2;
    const imagenAlto = filaAlto - 60;

    filas.forEach((f, i) => {
      const posicion = i % 4;
      if (i > 0 && posicion === 0) doc.addPage();

      const col = posicion % 2;
      const fil = Math.floor(posicion / 2);
      const x = margenX + col * colAncho;
      const y = areaY + fil * filaAlto;
      const archivoLocal = archivoPorMotorista.get(f.motoristaId);

      doc.rect(x + 6, y, colAncho - 12, imagenAlto).stroke('#CCCCCC');

      if (archivoLocal) {
        try {
          doc.image(path.join(UPLOADS_BOLETAS_DIR, archivoLocal), x + 6, y, {
            fit: [colAncho - 12, imagenAlto],
            align: 'center',
            valign: 'center'
          });
        } catch {
          // PDFKit no puede incrustar todos los formatos (ej. WEBP) —
          // se avisa en vez de tumbar la generación de todo el PDF.
          doc.font('Helvetica').fontSize(9).fillColor('#666')
            .text('No se pudo previsualizar esta imagen.', x + 16, y + imagenAlto / 2 - 10, { width: colAncho - 32, align: 'center' });
          doc.fillColor('#000');
        }
      } else {
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#999')
          .text('Sin boleta cargada', x + 16, y + imagenAlto / 2 - 6, { width: colAncho - 32, align: 'center' });
        doc.fillColor('#000');
      }

      const yEtiqueta = y + imagenAlto + 6;
      doc.font('Helvetica-Bold').fontSize(9.5).text(`${f.codigo} — ${f.nombre}`, x + 6, yEtiqueta, { width: colAncho - 12 });
      doc.font('Helvetica').fontSize(9)
        .text(`Fecha: ${formatearFecha(f.fecha)}   Repartos: ${f.cantidadRepartos ?? 0}`, x + 6, yEtiqueta + 14, { width: colAncho - 12 });
      const comentario = comentarioPorMotorista.get(f.motoristaId);
      if (comentario) {
        doc.font('Helvetica-Oblique').fontSize(9)
          .text(`Comentario: ${comentario}`, x + 6, yEtiqueta + 28, { width: colAncho - 12, height: 22, ellipsis: true });
        doc.font('Helvetica');
      }
    });
  }

  doc.end();
}));

function siNo(valor) {
  return valor ? 'Sí' : 'No';
}

// Dibuja la ficha de personal: encabezado (igual estilo que el resto de
// informes), foto a la derecha, y el resto de la información organizada
// en las mismas secciones que la pantalla de administración de Personal
// (Datos personales, Datos bancarios, Información laboral y personal,
// Datos de los padres, Documentos adjuntos).
function dibujarFichaPersonalPDF(doc, persona, rutaFoto) {
  const x = 40;
  const anchoUtil = doc.page.width - 80;
  const y0 = 40;

  doc.rect(x, y0, 260, 40).fillAndStroke('#EAEAEA', '#000000');
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(13)
    .text('FICHA DE PERSONAL', x + 10, y0 + 14, { width: 240 });
  doc.image(LOGO_MANDAME_PATH, x + anchoUtil - 150, y0, { width: 110 });

  let y = y0 + 52;

  function saltoDePaginaSiNecesario(alturaEstimada) {
    if (y + alturaEstimada > doc.page.height - 50) {
      doc.addPage();
      y = 40;
    }
  }

  function seccion(titulo) {
    saltoDePaginaSiNecesario(40);
    y += 6;
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0B5C4C').text(titulo.toUpperCase(), x, y);
    doc.moveTo(x, y + 14).lineTo(x + anchoUtil, y + 14).strokeColor('#CCCCCC').stroke();
    doc.fillColor('#000');
    y += 22;
  }

  // Cada fila mide su propio alto (las etiquetas y valores largos pueden
  // partirse en dos líneas) y recién entonces avanza "y" lo que hizo
  // falta — así ninguna fila se monta sobre la siguiente.
  function fila(pares) {
    const anchoCol = anchoUtil / pares.length;
    const anchoTexto = anchoCol - 10;
    let alturaMax = 0;

    saltoDePaginaSiNecesario(34);

    pares.forEach(([label, valor], idx) => {
      const cx = x + idx * anchoCol;
      doc.font('Helvetica-Bold').fontSize(8.5);
      const alturaLabel = doc.heightOfString(label.toUpperCase(), { width: anchoTexto });
      doc.text(label.toUpperCase(), cx, y, { width: anchoTexto });

      const yValor = y + alturaLabel + 3;
      doc.font('Helvetica').fontSize(9.5);
      const textoValor = valor || '—';
      doc.text(textoValor, cx, yValor, { width: anchoTexto });
      const alturaValor = doc.heightOfString(textoValor, { width: anchoTexto });

      alturaMax = Math.max(alturaMax, alturaLabel + 3 + alturaValor);
    });

    y += alturaMax + 12;
  }

  // Igual que fila(), pero para estados sí/no (documentos adjuntos): dibuja
  // el ✓ o la ✗ como trazos vectoriales en vez de caracteres de fuente,
  // porque Helvetica (la fuente estándar de PDFKit) no trae esos glifos.
  function filaEstados(pares) {
    const anchoCol = anchoUtil / pares.length;
    const anchoTexto = anchoCol - 10;
    const tamanoIcono = 9;
    let alturaMax = 0;

    saltoDePaginaSiNecesario(34);

    pares.forEach(([label, tiene], idx) => {
      const cx = x + idx * anchoCol;
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#000');
      const alturaLabel = doc.heightOfString(label.toUpperCase(), { width: anchoTexto });
      doc.text(label.toUpperCase(), cx, y, { width: anchoTexto });

      const yValor = y + alturaLabel + 3;
      const color = tiene ? '#0B5C4C' : '#9E2A2A';
      const iconoY = yValor + 1;

      doc.strokeColor(color).lineWidth(1.6);
      if (tiene) {
        doc.moveTo(cx, iconoY + 4.5).lineTo(cx + 3.5, iconoY + 8).lineTo(cx + tamanoIcono, iconoY).stroke();
      } else {
        doc.moveTo(cx, iconoY).lineTo(cx + tamanoIcono, iconoY + tamanoIcono)
          .moveTo(cx + tamanoIcono, iconoY).lineTo(cx, iconoY + tamanoIcono).stroke();
      }

      const textoValor = tiene ? 'Adjuntado' : 'No adjuntado';
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(color)
        .text(textoValor, cx + tamanoIcono + 6, yValor, { width: anchoTexto - tamanoIcono - 6 });
      doc.fillColor('#000');

      const alturaValor = doc.heightOfString(textoValor, { width: anchoTexto - tamanoIcono - 6 });
      alturaMax = Math.max(alturaMax, alturaLabel + 3 + Math.max(alturaValor, tamanoIcono));
    });

    y += alturaMax + 12;
  }

  // "Datos personales" va en un recuadro tipo currículum: la foto queda
  // dentro del mismo bloque, a la derecha, junto con los campos.
  {
    const anchoFoto = rutaFoto ? 95 : 0;
    const espacioFoto = rutaFoto ? anchoFoto + 16 : 0;
    const anchoTexto = anchoUtil - espacioFoto;
    const padding = 14;

    const filasPersonales = [
      [['Código', persona.codigo], ['Nombre completo', persona.nombres], ['DPI', persona.dpi]],
      [['Puesto', persona.puesto], ['CAD (sucursal)', persona.sucursalNombre], ['Estado', persona.estado === 'I' ? 'Dado de baja' : 'Activo']],
      [['Teléfono', persona.telefono], ['Correo electrónico', persona.correo]]
    ];

    function medirFila(pares, ancho) {
      const anchoCol = ancho / pares.length;
      const anchoCelda = anchoCol - 10;
      let alturaMax = 0;
      pares.forEach(([label, valor]) => {
        doc.font('Helvetica-Bold').fontSize(8.5);
        const alturaLabel = doc.heightOfString(label.toUpperCase(), { width: anchoCelda });
        doc.font('Helvetica').fontSize(9.5);
        const alturaValor = doc.heightOfString(valor || '—', { width: anchoCelda });
        alturaMax = Math.max(alturaMax, alturaLabel + 3 + alturaValor);
      });
      return alturaMax;
    }

    let alturaContenido = 22; // título de la sección + su línea
    filasPersonales.forEach((pares) => { alturaContenido += medirFila(pares, anchoTexto) + 12; });

    const alturaRecuadro = Math.max(alturaContenido, anchoFoto + padding * 2) + padding;
    saltoDePaginaSiNecesario(alturaRecuadro);

    doc.rect(x, y, anchoUtil, alturaRecuadro).strokeColor('#CCCCCC').lineWidth(1).stroke();

    if (rutaFoto) {
      try {
        doc.image(rutaFoto, x + anchoUtil - anchoFoto - padding, y + padding, { width: anchoFoto, height: anchoFoto, fit: [anchoFoto, anchoFoto] });
      } catch {
        // Si el archivo de foto no se puede leer, se omite sin romper la ficha.
      }
    }

    let yLocal = y + padding;
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0B5C4C').text('DATOS PERSONALES', x + padding, yLocal);
    doc.moveTo(x + padding, yLocal + 14).lineTo(x + anchoTexto - padding, yLocal + 14).strokeColor('#CCCCCC').stroke();
    doc.fillColor('#000');
    yLocal += 22;

    filasPersonales.forEach((pares) => {
      const anchoCol = anchoTexto / pares.length;
      const anchoCelda = anchoCol - 10;
      let alturaMax = 0;
      pares.forEach(([label, valor], idx) => {
        const cx = x + padding + idx * anchoCol;
        doc.font('Helvetica-Bold').fontSize(8.5);
        const alturaLabel = doc.heightOfString(label.toUpperCase(), { width: anchoCelda });
        doc.text(label.toUpperCase(), cx, yLocal, { width: anchoCelda });

        const yValor = yLocal + alturaLabel + 3;
        doc.font('Helvetica').fontSize(9.5);
        const textoValor = valor || '—';
        doc.text(textoValor, cx, yValor, { width: anchoCelda });
        const alturaValor = doc.heightOfString(textoValor, { width: anchoCelda });

        alturaMax = Math.max(alturaMax, alturaLabel + 3 + alturaValor);
      });
      yLocal += alturaMax + 12;
    });

    y += alturaRecuadro + 14;
  }

  seccion('Contacto de emergencia');
  fila([
    ['Nombre', persona.contactoEmergenciaNombre],
    ['Teléfono', persona.contactoEmergenciaTelefono],
    ['Relación', persona.contactoEmergenciaRelacion]
  ]);

  seccion('Datos bancarios');
  fila([['Número de cuenta', persona.numeroCuenta], ['Banco', persona.banco], ['Tipo de cuenta', persona.tipoCuenta]]);

  seccion('Información laboral y personal');
  fila([['IGSS', persona.igss], ['Estado civil', persona.estadoCivil], ['Nombre del cónyuge', persona.nombreConyuge]]);
  fila([
    ['Fecha inicio de labores', persona.fechaInicioLabores ? formatearFecha(persona.fechaInicioLabores) : ''],
    ['Fecha finaliza labores', persona.fechaFinLabores ? formatearFecha(persona.fechaFinLabores) : ''],
    ['Seguro de vida', siNo(persona.seguroVida)]
  ]);

  seccion('Datos de los padres');
  fila([['Nombre del padre', persona.nombrePadre], ['Nombre de la madre', persona.nombreMadre]]);

  if (persona.tambienMotorista) {
    seccion('Datos de motorista');
    fila([
      ['Tipo de motorista', persona.tipoMotorista === 'TURNO' ? 'Turno (sáb-dom)' : 'Fijo'],
      ['Placa asignada', persona.placa],
      ['Licencia de conducir', persona.licencia]
    ]);
  }

  seccion('Documentos adjuntos');
  const paresDocumentos = TIPOS_DOCUMENTO_PERSONAL.map((d) => [d.etiqueta, persona.documentosSubidos.includes(d.tipo)]);
  for (let i = 0; i < paresDocumentos.length; i += 3) {
    filaEstados(paresDocumentos.slice(i, i + 3));
  }
}

// GET /api/informes/ficha-personal?personaId=
// Genera la ficha completa de una persona (foto + toda la información
// capturada en Administración > Personal) en PDF. El listado de
// personas para elegir se arma con /informes/asistencia/motoristas
// (mismo filtro: motoristas activos de un CAD al que el usuario tenga acceso).
router.get('/ficha-personal', asyncHandler(async (req, res) => {
  const { personaId } = req.query;
  if (!personaId) {
    return res.status(400).json({ error: 'Debes seleccionar una persona.' });
  }

  let [[persona]] = await pool.query(
    `SELECT p.persona_id AS id, p.codigo_interno AS codigo,
            CONCAT(p.nombres,' ',p.apellidos) AS nombres,
            p.dpi, p.estado, cp.nombre AS puesto,
            s.sucursal_id AS sucursalId, s.nombre AS sucursalNombre,
            p.telefono, p.correo,
            p.contacto_emergencia_nombre AS contactoEmergenciaNombre,
            p.contacto_emergencia_telefono AS contactoEmergenciaTelefono,
            p.contacto_emergencia_relacion AS contactoEmergenciaRelacion,
            p.numero_cuenta AS numeroCuenta, p.banco, p.tipo_cuenta AS tipoCuenta,
            p.igss, p.estado_civil AS estadoCivil, p.nombre_conyuge AS nombreConyuge,
            p.nombre_padre AS nombrePadre, p.nombre_madre AS nombreMadre,
            p.fecha_inicio_labores AS fechaInicioLabores, p.fecha_fin_labores AS fechaFinLabores,
            p.seguro_vida AS seguroVida, p.foto_url AS fotoUrl,
            m.persona_id IS NOT NULL AS tambienMotorista, m.tipo_motorista AS tipoMotorista, m.placa, m.licencia
     FROM persona p
     JOIN catalogo_puesto cp ON cp.puesto_id = p.puesto_id
     LEFT JOIN sucursal s ON s.sucursal_id = p.sucursal_base_id
     LEFT JOIN motorista m ON m.persona_id = p.persona_id
     WHERE p.persona_id = ?`,
    [personaId]
  );

  if (!persona) {
    return res.status(404).json({ error: 'Personal no encontrado.' });
  }

  // Mismas reglas que Catálogos > Personal: ver la persona y, aparte,
  // los datos sensibles solo para Admin, Gerente y Supervisor.
  const { permitido } = await personaConsultable(req, personaId);
  if (!permitido) {
    return res.status(403).json({ error: 'No tienes acceso a la ficha de esta persona.' });
  }
  if (!puedeVerDatosSensibles(req)) persona = ocultarSensibles(persona);

  const [documentos] = await pool.query('SELECT tipo FROM persona_documento WHERE persona_id = ?', [personaId]);
  persona.documentosSubidos = documentos.map((d) => d.tipo);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="ficha-personal-${persona.codigo}.pdf"`);

  const doc = new PDFDocument({ margin: 0, size: 'LETTER' });
  doc.pipe(res);

  const rutaFoto = persona.fotoUrl && fs.existsSync(path.join(UPLOADS_DIR, persona.fotoUrl))
    ? path.join(UPLOADS_DIR, persona.fotoUrl)
    : null;
  dibujarFichaPersonalPDF(doc, persona, rutaFoto);

  doc.end();
}));

// Dibuja la tabla de "Asistencia general": mismas columnas que se ven en
// pantalla (CAD, Fecha, Codint, Nombre, Entrada, Salida, Repts, Tarifa),
// con encabezado repetido si el listado no cabe en una sola página. Como
// ahora el rango puede cubrir varios días, se agrega la columna Fecha
// para distinguir cada fila.
function dibujarAsistenciaGeneralPDF(doc, filas, fechaInicio, fechaFin) {
  const x = 40;
  const y0 = 40;
  const anchoUtil = doc.page.width - 80;

  const columnas = [
    { titulo: 'CAD', ancho: 0.17 },
    { titulo: 'FECHA', ancho: 0.10 },
    { titulo: 'COD', ancho: 0.08 },
    { titulo: 'NOMBRE', ancho: 0.22 },
    { titulo: 'ENTRADA', ancho: 0.12 },
    { titulo: 'SALIDA', ancho: 0.12 },
    { titulo: 'REPARTOS', ancho: 0.08 },
    { titulo: 'TARIFA', ancho: 0.11 }
  ].map((c) => ({ ...c, ancho: c.ancho * anchoUtil }));

  let y = y0;

  function encabezadoPagina() {
    const textoFecha = fechaInicio === fechaFin
      ? `Fecha: ${formatearFecha(fechaInicio)}`
      : `Del ${formatearFecha(fechaInicio)} al ${formatearFecha(fechaFin)}`;
    doc.image(LOGO_MANDAME_PATH, x + anchoUtil - 110, y, { width: 110 });
    doc.font('Helvetica-Bold').fontSize(16).text('Asistencia general', x, y);
    doc.font('Helvetica').fontSize(10).fillColor('#5B6270').text(textoFecha, x, y + 20);
    doc.fillColor('#000');
    y += 50;
    encabezadoTabla();
  }

  function encabezadoTabla() {
    let cx = x;
    columnas.forEach((col) => {
      doc.rect(cx, y, col.ancho, 22).fillAndStroke('#EAEAEA', '#000000');
      doc.fillColor('#000').font('Helvetica-Bold').fontSize(8.5)
        .text(col.titulo, cx + 4, y + 7, { width: col.ancho - 8, align: 'left' });
      cx += col.ancho;
    });
    y += 22;
  }

  function saltoDePaginaSiNecesario(alturaFila) {
    if (y + alturaFila > doc.page.height - 50) {
      doc.addPage();
      y = 40;
      encabezadoTabla();
    }
  }

  encabezadoPagina();

  if (filas.length === 0) {
    doc.font('Helvetica').fontSize(11).text('No hay motoristas con asistencia y cierre de turno para este rango de fechas.', x, y + 10);
    return;
  }

  filas.forEach((fila) => {
    const valores = [
      fila.sucursal || '',
      fila.fecha ? formatearFecha(fila.fecha) : '',
      fila.codigo != null ? String(fila.codigo) : '',
      fila.nombre || '',
      fila.horaIngreso || '—',
      fila.horaSalida || '—',
      fila.cantidadRepartos != null ? String(fila.cantidadRepartos) : '0',
      fila.tarifa || '—'
    ];

    let alturaFila = 0;
    valores.forEach((valor, idx) => {
      doc.font('Helvetica').fontSize(8.5);
      alturaFila = Math.max(alturaFila, doc.heightOfString(valor, { width: columnas[idx].ancho - 8 }));
    });
    alturaFila += 10;

    saltoDePaginaSiNecesario(alturaFila);

    let cx = x;
    valores.forEach((valor, idx) => {
      doc.rect(cx, y, columnas[idx].ancho, alturaFila).strokeColor('#DDDDDD').stroke();
      doc.font('Helvetica').fontSize(8.5).fillColor('#000')
        .text(valor, cx + 4, y + 5, { width: columnas[idx].ancho - 8 });
      cx += columnas[idx].ancho;
    });

    y += alturaFila;
  });

  saltoDePaginaSiNecesario(24);
  y += 10;
  doc.font('Helvetica-Bold').fontSize(10)
    .text(`Total con asistencia y cierre de turno: ${filas.length}`, x, y);
}

// Valida y devuelve { fechaInicio, fechaFin } a partir de los query
// params, o null (con la respuesta ya enviada) si faltan o el rango es
// inválido — compartido por los 3 endpoints de abajo.
function leerRangoFechas(req, res) {
  const { fechaInicio, fechaFin } = req.query;
  if (!fechaInicio || !fechaFin) {
    res.status(400).json({ error: 'La fecha de inicio y la fecha final son requeridas.' });
    return null;
  }
  if (fechaInicio > fechaFin) {
    res.status(400).json({ error: 'La fecha de inicio no puede ser posterior a la fecha final.' });
    return null;
  }
  return { fechaInicio, fechaFin };
}

// GET /api/informes/asistencia-general/preview?fechaInicio=&fechaFin=&sucursalId=
// Sin sucursalId trae todas las CAD a las que el usuario tiene acceso
// (igual que /boleta). Motoristas con asistencia y cierre de turno
// (reparto autorizado) en ese rango de fechas.
router.get('/asistencia-general/preview', asyncHandler(async (req, res) => {
  const rango = leerRangoFechas(req, res);
  if (!rango) return;
  const { sucursalId } = req.query;
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const filas = await obtenerFilasAsistenciaGeneral(req, rango.fechaInicio, rango.fechaFin, sucursalId);
  res.json(filas);
}));

// GET /api/informes/asistencia-general?fechaInicio=&fechaFin=&sucursalId=
router.get('/asistencia-general', asyncHandler(async (req, res) => {
  const rango = leerRangoFechas(req, res);
  if (!rango) return;
  const { sucursalId } = req.query;
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const filas = await obtenerFilasAsistenciaGeneral(req, rango.fechaInicio, rango.fechaFin, sucursalId);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="asistencia-general-${rango.fechaInicio}-a-${rango.fechaFin}.pdf"`);

  const doc = new PDFDocument({ margin: 0, size: 'LETTER', layout: 'landscape' });
  doc.pipe(res);
  dibujarAsistenciaGeneralPDF(doc, filas, rango.fechaInicio, rango.fechaFin);
  doc.end();
}));

// GET /api/informes/asistencia-general/excel?fechaInicio=&fechaFin=&sucursalId=
// Mismo listado que /asistencia-general, en formato .xlsx.
router.get('/asistencia-general/excel', asyncHandler(async (req, res) => {
  const rango = leerRangoFechas(req, res);
  if (!rango) return;
  const { sucursalId } = req.query;
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const filas = await obtenerFilasAsistenciaGeneral(req, rango.fechaInicio, rango.fechaFin, sucursalId);

  const libro = new ExcelJS.Workbook();
  const hoja = libro.addWorksheet('Asistencia general');

  hoja.columns = [
    { header: 'CAD', key: 'sucursal', width: 20 },
    { header: 'Fecha', key: 'fecha', width: 12 },
    { header: 'Cod', key: 'codigo', width: 10 },
    { header: 'Nombre', key: 'nombre', width: 32 },
    { header: 'Entrada', key: 'horaIngreso', width: 12 },
    { header: 'Salida', key: 'horaSalida', width: 12 },
    { header: 'Repartos', key: 'cantidadRepartos', width: 12 },
    { header: 'Tarifa', key: 'tarifa', width: 18 }
  ];
  hoja.getRow(1).font = { bold: true };

  filas.forEach((fila) => {
    hoja.addRow({
      sucursal: fila.sucursal || '',
      fecha: fila.fecha ? formatearFecha(fila.fecha) : '',
      codigo: fila.codigo ?? '',
      nombre: fila.nombre || '',
      horaIngreso: fila.horaIngreso || '',
      horaSalida: fila.horaSalida || '',
      cantidadRepartos: fila.cantidadRepartos ?? 0,
      tarifa: fila.tarifa || ''
    });
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="asistencia-general-${rango.fechaInicio}-a-${rango.fechaFin}.xlsx"`);

  await libro.xlsx.write(res);
  res.end();
}));

const INFORME_SEMANAL_TAM_PAGINA = 15;

// GET /api/informes/semanal/preview?anio=&semana=&sucursalId=&pagina=
// Vista previa en JSON del Informe semanal (pago por motorista), paginada
// de 15 en 15. sucursalId es opcional: si no se manda, trae todos los CAD
// a los que tenga acceso el usuario. Solo Administrador: es información
// de pago real de los motoristas.
router.get('/semanal/preview', requireRole(), asyncHandler(async (req, res) => {
  const { anio, semana, sucursalId } = req.query;
  if (!anio || !semana) {
    return res.status(400).json({ error: 'Debes indicar año y número de semana.' });
  }
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const todasLasFilas = await obtenerFilasInformeSemanal(req, Number(anio), Number(semana), sucursalId);
  const totalPaginas = Math.max(1, Math.ceil(todasLasFilas.length / INFORME_SEMANAL_TAM_PAGINA));
  const pagina = Math.min(Math.max(1, Number(req.query.pagina) || 1), totalPaginas);
  const inicio = (pagina - 1) * INFORME_SEMANAL_TAM_PAGINA;

  res.json({
    filas: todasLasFilas.slice(inicio, inicio + INFORME_SEMANAL_TAM_PAGINA),
    total: todasLasFilas.length,
    pagina,
    totalPaginas,
    tamPagina: INFORME_SEMANAL_TAM_PAGINA
  });
}));

// GET /api/informes/semanal/excel?anio=&semana=&sucursalId=
// El Excel se exporta completo (sin paginar): la paginación es solo
// para la vista previa en pantalla. Solo Administrador.
router.get('/semanal/excel', requireRole(), asyncHandler(async (req, res) => {
  const { anio, semana, sucursalId } = req.query;
  if (!anio || !semana) {
    return res.status(400).json({ error: 'Debes indicar año y número de semana.' });
  }
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const filas = await obtenerFilasInformeSemanal(req, Number(anio), Number(semana), sucursalId);

  const libro = new ExcelJS.Workbook();
  const hoja = libro.addWorksheet('Informe semanal');

  hoja.columns = [
    { header: 'CAD', key: 'codigoCad', width: 10 },
    { header: 'CODIGO', key: 'codigo', width: 10 },
    { header: 'TIENDA', key: 'sucursal', width: 24 },
    { header: 'NOMBRE', key: 'nombre', width: 30 },
    { header: 'LICENCIA', key: 'licencia', width: 14 },
    { header: 'LU', key: 'lu', width: 6 },
    { header: 'MA', key: 'ma', width: 6 },
    { header: 'MI', key: 'mi', width: 6 },
    { header: 'JU', key: 'ju', width: 6 },
    { header: 'VI', key: 'vi', width: 6 },
    { header: 'SA', key: 'sa', width: 6 },
    { header: 'DO', key: 'do', width: 6 },
    { header: 'TOTAL DIAS LABORADOS FDS', key: 'totalDiasLaborados', width: 14 },
    { header: 'TARIFA SIN IVA', key: 'tarifaSinIva', width: 14 },
    { header: 'HORAS TRABAJADAS', key: 'horasTrabajadas', width: 14 },
    { header: 'TOTAL HORAS TRABAJADAS', key: 'totalHorasTrabajadas', width: 16 },
    { header: 'TOTAL DIAS SIN IVA', key: 'totalDiasSinIva', width: 16 },
    { header: 'TOTAL GENERAL SIN IVA', key: 'totalGeneralSinIva', width: 16 },
    { header: 'TOTAL GENERAL IVA (12%)', key: 'totalGeneralIva', width: 18 },
    { header: 'TOTAL GENERAL', key: 'totalGeneral', width: 16 },
    { header: 'TIPO DE PLAZA', key: 'tipoPlaza', width: 18 },
    { header: 'COMENTARIOS', key: 'comentarios', width: 20 },
    { header: 'SEMANA', key: 'semana', width: 10 },
    { header: 'RANGO DE FECHA', key: 'rangoFecha', width: 26 }
  ];
  hoja.getRow(1).font = { bold: true };

  filas.forEach((fila) => {
    hoja.addRow({
      codigoCad: fila.codigoCad || '',
      codigo: fila.codigo ?? '',
      sucursal: fila.sucursal || '',
      nombre: fila.nombre || '',
      licencia: fila.licencia || '',
      lu: fila.dias.lu ? 1 : '',
      ma: fila.dias.ma ? 1 : '',
      mi: fila.dias.mi ? 1 : '',
      ju: fila.dias.ju ? 1 : '',
      vi: fila.dias.vi ? 1 : '',
      sa: fila.dias.sa ? 1 : '',
      do: fila.dias.do ? 1 : '',
      totalDiasLaborados: fila.totalDiasLaborados,
      tarifaSinIva: fila.tarifaSinIva,
      horasTrabajadas: Math.round(fila.totalHorasTrabajadas * 100) / 100,
      totalHorasTrabajadas: Math.round(fila.totalHorasTrabajadas * 100) / 100,
      totalDiasSinIva: Math.round(fila.totalDiasSinIva * 100) / 100,
      totalGeneralSinIva: Math.round(fila.totalGeneralSinIva * 100) / 100,
      totalGeneralIva: Math.round(fila.totalGeneralIva * 100) / 100,
      totalGeneral: Math.round(fila.totalGeneral * 100) / 100,
      tipoPlaza: fila.tipoPlaza,
      comentarios: fila.comentarios || '',
      semana: fila.semana,
      rangoFecha: fila.rangoFecha
    });
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="informe-semanal-semana-${semana}-${anio}.xlsx"`);

  await libro.xlsx.write(res);
  res.end();
}));

// Trae, por cada motorista activo de un CAD (o de todos los CAD a los
// que el usuario tenga acceso), cuántos de los 12 documentos de
// TIPOS_DOCUMENTO_PERSONAL ya tiene cargados, el porcentaje, y el
// detalle de cuáles le faltan y cuáles ya subió.
async function obtenerFilasDocumentosMotoristas(req, sucursalId) {
  const condiciones = [`p.estado = 'A'`, `m.estado = 'A'`];
  const params = [];
  if (sucursalId) {
    condiciones.push('s.sucursal_id = ?');
    params.push(Number(sucursalId));
  } else if (!esAdministrador(req)) {
    condiciones.push('s.sucursal_id IN (?)');
    params.push(req.user.sucursalIds?.length ? req.user.sucursalIds : [0]);
  }

  const [motoristas] = await pool.query(
    `SELECT p.persona_id AS personaId, p.codigo_interno AS codigo,
            CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            s.sucursal_id AS sucursalId, s.codigo_cad AS codigoCad, s.nombre AS sucursal
     FROM persona p
     JOIN motorista m ON m.persona_id = p.persona_id
     JOIN sucursal s ON s.sucursal_id = p.sucursal_base_id
     WHERE ${condiciones.join(' AND ')}
     ORDER BY s.nombre, p.nombres`,
    params
  );
  if (motoristas.length === 0) return [];

  const [documentos] = await pool.query(
    `SELECT persona_id AS personaId, tipo FROM persona_documento WHERE persona_id IN (?)`,
    [motoristas.map((m) => m.personaId)]
  );
  const documentosPorPersona = new Map();
  for (const d of documentos) {
    if (!documentosPorPersona.has(d.personaId)) documentosPorPersona.set(d.personaId, new Set());
    documentosPorPersona.get(d.personaId).add(d.tipo);
  }

  const totalDocumentos = TIPOS_DOCUMENTO_PERSONAL.length;
  return motoristas.map((mot) => {
    const subidos = documentosPorPersona.get(mot.personaId) ?? new Set();
    const cargados = TIPOS_DOCUMENTO_PERSONAL.filter((d) => subidos.has(d.tipo)).map((d) => d.etiqueta);
    const faltantes = TIPOS_DOCUMENTO_PERSONAL.filter((d) => !subidos.has(d.tipo)).map((d) => d.etiqueta);
    return {
      ...mot,
      totalDocumentos,
      documentosCargados: cargados.length,
      documentosFaltantes: faltantes.length,
      porcentaje: Math.round((cargados.length / totalDocumentos) * 100),
      detalleCargados: cargados,
      detalleFaltantes: faltantes
    };
  });
}

function colorPorcentaje(porcentaje) {
  if (porcentaje === 100) return '#0B5C4C';
  if (porcentaje >= 50) return '#8F5710';
  return '#9E2A2A';
}

// Una tarjeta por motorista (código, nombre, CAD, % y las dos listas
// de "faltan"/"ya subidos"), con encabezado (logo + fecha de
// generación + CAD filtrado) y pie con "Página X de Y" en cada hoja.
function dibujarDocumentosMotoristasPDF(doc, filas, nombreFiltro) {
  const x = 40;
  const anchoUtil = doc.page.width - 80;
  let y = 40;

  const ahora = new Date();
  const fechaGeneracion = `${String(ahora.getDate()).padStart(2, '0')}/${String(ahora.getMonth() + 1).padStart(2, '0')}/${ahora.getFullYear()} ${String(ahora.getHours()).padStart(2, '0')}:${String(ahora.getMinutes()).padStart(2, '0')}`;

  function encabezado() {
    doc.image(LOGO_MANDAME_PATH, x + anchoUtil - 110, y, { width: 110 });
    doc.font('Helvetica-Bold').fontSize(16).fillColor('#000').text('Documentos motoristas', x, y);
    doc.font('Helvetica').fontSize(9).fillColor('#5B6270')
      .text(`Generado: ${fechaGeneracion}`, x, y + 20)
      .text(`CAD: ${nombreFiltro}`, x, y + 33);
    doc.fillColor('#000');
    y += 58;
  }

  function saltoDePaginaSiNecesario(altura) {
    if (y + altura > doc.page.height - 50) {
      doc.addPage();
      y = 40;
      encabezado();
    }
  }

  encabezado();

  if (filas.length === 0) {
    doc.font('Helvetica').fontSize(11).text('No hay motoristas activos para este CAD.', x, y + 10);
  }

  filas.forEach((fila) => {
    doc.font('Helvetica').fontSize(8.5);
    const anchoColLista = (anchoUtil - 20) / 2;
    const altoFaltan = fila.detalleFaltantes.length
      ? doc.heightOfString(fila.detalleFaltantes.map((d) => `•  ${d}`).join('\n'), { width: anchoColLista })
      : 12;
    const altoSubidos = fila.detalleCargados.length
      ? doc.heightOfString(fila.detalleCargados.map((d) => `•  ${d}`).join('\n'), { width: anchoColLista })
      : 12;
    const altoBloque = 20 + 16 + Math.max(altoFaltan, altoSubidos) + 20;

    saltoDePaginaSiNecesario(altoBloque);

    doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#000')
      .text(`${fila.codigo ?? ''} — ${fila.nombre}`, x, y, { width: anchoUtil - 90 });
    doc.font('Helvetica').fontSize(8).fillColor('#5B6270')
      .text(`${fila.codigoCad || ''} ${fila.sucursal || ''} · ${fila.documentosCargados}/${fila.totalDocumentos} documentos`, x, y + 14, { width: anchoUtil - 90 });
    doc.font('Helvetica-Bold').fontSize(13).fillColor(colorPorcentaje(fila.porcentaje))
      .text(`${fila.porcentaje}%`, x + anchoUtil - 70, y, { width: 70, align: 'right' });
    doc.fillColor('#000');
    y += 28;

    doc.rect(x, y, anchoUtil, 4).fill('#E3E5EA');
    doc.rect(x, y, anchoUtil * (fila.porcentaje / 100), 4).fill(colorPorcentaje(fila.porcentaje));
    doc.fillColor('#000');
    y += 12;

    const yListas = y;
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#9E2A2A')
      .text(`FALTAN (${fila.documentosFaltantes})`, x, yListas, { width: anchoColLista });
    doc.font('Helvetica').fontSize(8).fillColor('#1C222E')
      .text(fila.detalleFaltantes.length ? fila.detalleFaltantes.map((d) => `•  ${d}`).join('\n') : 'Ninguno — expediente completo.', x, yListas + 12, { width: anchoColLista });

    doc.font('Helvetica-Bold').fontSize(8).fillColor('#0B5C4C')
      .text(`YA SUBIDOS (${fila.documentosCargados})`, x + anchoColLista + 20, yListas, { width: anchoColLista });
    doc.font('Helvetica').fontSize(8).fillColor('#1C222E')
      .text(fila.detalleCargados.length ? fila.detalleCargados.map((d) => `•  ${d}`).join('\n') : 'Ninguno todavía.', x + anchoColLista + 20, yListas + 12, { width: anchoColLista });

    y = yListas + 12 + Math.max(altoFaltan, altoSubidos) + 14;
    doc.moveTo(x, y).lineTo(x + anchoUtil, y).strokeColor('#E3E5EA').stroke();
    y += 10;
  });

  // Numeración "Página X de Y" — se dibuja al final porque recién ahí
  // se sabe cuántas páginas hay en total (bufferPages:true lo permite).
  const totalPaginas = doc.bufferedPageRange().count;
  for (let i = 0; i < totalPaginas; i++) {
    doc.switchToPage(i);
    doc.font('Helvetica').fontSize(8).fillColor('#8B92A0')
      .text(`Página ${i + 1} de ${totalPaginas}`, x, doc.page.height - 30, { width: anchoUtil, align: 'center' });
  }
}

// GET /api/informes/documentos-motoristas?sucursalId=
router.get('/documentos-motoristas', asyncHandler(async (req, res) => {
  const { sucursalId } = req.query;
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }
  const filas = await obtenerFilasDocumentosMotoristas(req, sucursalId);

  let nombreFiltro = 'Todos los CAD a los que tiene acceso';
  if (sucursalId) {
    const [[sucursal]] = await pool.query('SELECT nombre FROM sucursal WHERE sucursal_id = ?', [Number(sucursalId)]);
    nombreFiltro = sucursal?.nombre || nombreFiltro;
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="documentos-motoristas.pdf"');

  const doc = new PDFDocument({ margin: 0, size: 'LETTER', bufferPages: true });
  doc.pipe(res);
  dibujarDocumentosMotoristasPDF(doc, filas, nombreFiltro);
  doc.end();
}));

// GET /api/informes/documentos-motoristas/preview?sucursalId=
router.get('/documentos-motoristas/preview', asyncHandler(async (req, res) => {
  const { sucursalId } = req.query;
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }
  const filas = await obtenerFilasDocumentosMotoristas(req, sucursalId);
  res.json(filas);
}));

// GET /api/informes/documentos-motoristas/excel?sucursalId=
router.get('/documentos-motoristas/excel', asyncHandler(async (req, res) => {
  const { sucursalId } = req.query;
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }
  const filas = await obtenerFilasDocumentosMotoristas(req, sucursalId);

  const libro = new ExcelJS.Workbook();
  const hoja = libro.addWorksheet('Documentos motoristas');
  hoja.columns = [
    { header: 'CAD', key: 'codigoCad', width: 10 },
    { header: 'TIENDA', key: 'sucursal', width: 24 },
    { header: 'CODIGO', key: 'codigo', width: 10 },
    { header: 'NOMBRE', key: 'nombre', width: 30 },
    { header: 'DOCUMENTOS CARGADOS', key: 'documentosCargados', width: 18 },
    { header: 'DOCUMENTOS FALTANTES', key: 'documentosFaltantes', width: 18 },
    { header: '% COMPLETO', key: 'porcentaje', width: 12 },
    { header: 'DETALLE FALTANTES', key: 'detalleFaltantes', width: 50 },
    { header: 'DETALLE CARGADOS', key: 'detalleCargados', width: 50 }
  ];
  hoja.getRow(1).font = { bold: true };

  filas.forEach((fila) => {
    hoja.addRow({
      codigoCad: fila.codigoCad || '',
      sucursal: fila.sucursal || '',
      codigo: fila.codigo ?? '',
      nombre: fila.nombre || '',
      documentosCargados: `${fila.documentosCargados}/${fila.totalDocumentos}`,
      documentosFaltantes: fila.documentosFaltantes,
      porcentaje: `${fila.porcentaje}%`,
      detalleFaltantes: fila.detalleFaltantes.join(', ') || '—',
      detalleCargados: fila.detalleCargados.join(', ') || '—'
    });
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="documentos-motoristas.xlsx"');

  await libro.xlsx.write(res);
  res.end();
}));

// ---------------------------------------------------------------------------
// Personal de baja: quién se dio de baja, cuándo y por qué, por CAD.
// ---------------------------------------------------------------------------
const MOTIVOS_BAJA_INFORME = { RENUNCIA: 'Renuncia', DESPIDO: 'Despido', ABANDONO: 'Abandono de trabajo' };
const FECHA_VALIDA = /^\d{4}-\d{2}-\d{2}$/;

async function obtenerPersonalBaja(req, { sucursalId, desde, hasta, motivo, todos }) {
  const condiciones = [`p.estado = 'I'`];
  const params = [];
  if (sucursalId) {
    condiciones.push('p.sucursal_base_id = ?');
    params.push(Number(sucursalId));
  } else if (!veTodoElPersonal(req)) {
    condiciones.push('p.sucursal_base_id IN (?)');
    params.push(req.user.sucursalIds?.length ? req.user.sucursalIds : [0]);
  }
  if (desde && FECHA_VALIDA.test(desde)) { condiciones.push('DATE(p.fecha_baja) >= ?'); params.push(desde); }
  if (hasta && FECHA_VALIDA.test(hasta)) { condiciones.push('DATE(p.fecha_baja) <= ?'); params.push(hasta); }
  if (motivo && MOTIVOS_BAJA_INFORME[motivo]) { condiciones.push('p.motivo_baja = ?'); params.push(motivo); }
  if (!todos) condiciones.push(`cp.nombre = 'Motorista'`); // solo pilotos

  const [rows] = await pool.query(
    `SELECT p.persona_id AS personaId, p.codigo_interno AS codigo,
            CONCAT(p.nombres, ' ', p.apellidos) AS nombre, cp.nombre AS puesto,
            s.codigo_cad AS codigoCad, s.nombre AS sucursal,
            p.fecha_baja AS fechaBaja, p.motivo_baja AS motivoBaja,
            CONCAT(pu.nombres, ' ', pu.apellidos) AS bajaPor,
            EXISTS (
              SELECT 1 FROM auditoria a
               WHERE a.tabla = 'persona' AND a.registro_id = p.persona_id
                 AND JSON_UNQUOTE(JSON_EXTRACT(a.valores_despues, '$.origen')) LIKE 'fecha aproximada%'
                 AND JSON_UNQUOTE(JSON_EXTRACT(a.valores_despues, '$.fecha_baja')) = DATE_FORMAT(p.fecha_baja, '%Y-%m-%d %H:%i:%s')
            ) AS fechaAproximada
       FROM persona p
       JOIN catalogo_puesto cp ON cp.puesto_id = p.puesto_id
       LEFT JOIN sucursal s ON s.sucursal_id = p.sucursal_base_id
       LEFT JOIN usuario u ON u.usuario_id = p.baja_usuario_id
       LEFT JOIN persona pu ON pu.persona_id = u.persona_id
      WHERE ${condiciones.join(' AND ')}
      ORDER BY p.fecha_baja IS NULL, p.fecha_baja DESC, p.nombres`,
    params
  );
  return rows.map((r) => ({
    ...r,
    motivo: MOTIVOS_BAJA_INFORME[r.motivoBaja] || 'Sin registrar',
    fechaAproximada: !!r.fechaAproximada,
    bajaPor: r.bajaPor || (r.fechaBaja ? 'Carga inicial' : '—')
  }));
}

function resumenPersonalBaja(filas) {
  const porMotivo = { Renuncia: 0, Despido: 0, 'Abandono de trabajo': 0, 'Sin registrar': 0 };
  for (const f of filas) porMotivo[f.motivo] = (porMotivo[f.motivo] || 0) + 1;
  return { total: filas.length, porMotivo };
}

function filtrosPersonalBaja(req) {
  const { sucursalId, desde, hasta, motivo, alcance } = req.query;
  if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
    throw Object.assign(new Error('No tienes acceso a esta sucursal.'), { status: 403 });
  }
  return { sucursalId, desde, hasta, motivo, todos: alcance === 'todos' };
}

// "2026-12-02 14:35:10" -> "02/12/2026 14:35"
function fechaHoraCorta(f) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(f || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : 'Sin registrar';
}

// GET /api/informes/personal-baja/preview?sucursalId=&desde=&hasta=&motivo=&alcance=todos
router.get('/personal-baja/preview', requireRole('Gerente', 'Supervisor', 'Digitador'), asyncHandler(async (req, res) => {
  const filas = await obtenerPersonalBaja(req, filtrosPersonalBaja(req));
  res.json({ filas, resumen: resumenPersonalBaja(filas) });
}));

// GET /api/informes/personal-baja/pdf?... (mismos filtros)
router.get('/personal-baja/pdf', requireRole('Gerente', 'Supervisor', 'Digitador'), asyncHandler(async (req, res) => {
  const filtros = filtrosPersonalBaja(req);
  const filas = await obtenerPersonalBaja(req, filtros);
  const resumen = resumenPersonalBaja(filas);

  let nombreCad = 'Todos los CAD a los que tiene acceso';
  if (filtros.sucursalId) {
    const [[s]] = await pool.query('SELECT nombre FROM sucursal WHERE sucursal_id = ?', [Number(filtros.sucursalId)]);
    nombreCad = s?.nombre || nombreCad;
  }
  const rango = filtros.desde || filtros.hasta
    ? `${filtros.desde ? formatearFecha(filtros.desde) : 'inicio'} al ${filtros.hasta ? formatearFecha(filtros.hasta) : 'hoy'}`
    : 'Todas las fechas';

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="personal-de-baja.pdf"');

  const doc = new PDFDocument({ margin: 0, size: 'LETTER', layout: 'landscape', bufferPages: true });
  doc.pipe(res);

  const x = 36;
  const anchoUtil = doc.page.width - 72;
  const altoPagina = doc.page.height;
  const ahora = new Date();
  const dos = (n) => String(n).padStart(2, '0');
  const generado = `${dos(ahora.getDate())}/${dos(ahora.getMonth() + 1)}/${ahora.getFullYear()} ${dos(ahora.getHours())}:${dos(ahora.getMinutes())}`;
  const columnas = [
    { titulo: 'Código', ancho: 0.08, campo: (f) => f.codigo ?? '' },
    { titulo: 'Nombre', ancho: 0.27, campo: (f) => f.nombre },
    { titulo: 'Puesto', ancho: 0.11, campo: (f) => f.puesto },
    { titulo: 'CAD', ancho: 0.17, campo: (f) => `${f.codigoCad ? f.codigoCad + ' · ' : ''}${f.sucursal || ''}` },
    { titulo: 'Fecha de baja', ancho: 0.13, campo: (f) => fechaHoraCorta(f.fechaBaja) + (f.fechaAproximada ? ' *' : '') },
    { titulo: 'Motivo', ancho: 0.12, campo: (f) => f.motivo },
    { titulo: 'Registró', ancho: 0.12, campo: (f) => f.bajaPor }
  ];
  let y = 36;

  function encabezadoTabla() {
    doc.rect(x, y, anchoUtil, 18).fill('#1A2340');
    let cx = x;
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#FFFFFF');
    for (const c of columnas) {
      doc.text(c.titulo.toUpperCase(), cx + 5, y + 5, { width: c.ancho * anchoUtil - 10, lineBreak: false });
      cx += c.ancho * anchoUtil;
    }
    y += 18;
  }

  // Encabezado del informe (solo en la primera página).
  try { doc.image(LOGO_MANDAME_PATH, x + anchoUtil - 110, y, { width: 110 }); } catch { /* sin logo */ }
  doc.font('Helvetica-Bold').fontSize(16).fillColor('#000').text('Personal de baja', x, y);
  doc.font('Helvetica').fontSize(9).fillColor('#5B6270')
    .text(`CAD: ${nombreCad}`, x, y + 22)
    .text(`Periodo: ${rango}    Motivo: ${MOTIVOS_BAJA_INFORME[filtros.motivo] || 'Todos'}    Personal: ${filtros.todos ? 'Todo el personal' : 'Solo motoristas'}`, x, y + 35)
    .text(`Generado: ${generado}`, x, y + 48);
  y += 70;

  // Resumen por motivo.
  const cajas = [['Total', resumen.total], ...Object.entries(resumen.porMotivo).filter(([k, v]) => v || k !== 'Sin registrar')];
  const anchoCaja = Math.min(140, (anchoUtil - (cajas.length - 1) * 8) / cajas.length);
  cajas.forEach(([etiqueta, valor], i) => {
    const cx = x + i * (anchoCaja + 8);
    doc.roundedRect(cx, y, anchoCaja, 40, 6).fillAndStroke('#F5F6F9', '#DFE2EA');
    doc.font('Helvetica-Bold').fontSize(15).fillColor('#1A2340').text(String(valor), cx + 10, y + 6, { width: anchoCaja - 20 });
    doc.font('Helvetica').fontSize(8).fillColor('#5B6270').text(etiqueta, cx + 10, y + 25, { width: anchoCaja - 20 });
  });
  y += 56;

  if (!filas.length) {
    doc.font('Helvetica').fontSize(11).fillColor('#5B6270').text('No hay personal dado de baja con estos filtros.', x, y);
  } else {
    encabezadoTabla();
    filas.forEach((f, i) => {
      doc.font('Helvetica').fontSize(8.5);
      const altos = columnas.map((c) => doc.heightOfString(String(c.campo(f)), { width: c.ancho * anchoUtil - 10 }));
      const alto = Math.max(16, Math.max(...altos) + 8);
      if (y + alto > altoPagina - 50) {
        doc.addPage();
        y = 36;
        encabezadoTabla();
      }
      if (i % 2 === 1) doc.rect(x, y, anchoUtil, alto).fill('#F5F6F9');
      let cx = x;
      for (const c of columnas) {
        doc.font(c.titulo === 'Motivo' ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5).fillColor('#1C222E')
          .text(String(c.campo(f)), cx + 5, y + 4, { width: c.ancho * anchoUtil - 10 });
        cx += c.ancho * anchoUtil;
      }
      y += alto;
    });
    if (filas.some((f) => f.fechaAproximada)) {
      if (y + 24 > altoPagina - 50) { doc.addPage(); y = 36; }
      doc.font('Helvetica').fontSize(8).fillColor('#5B6270')
        .text('* Fecha aproximada: bajas anteriores a noviembre de 2026, tomadas del último movimiento registrado de la persona.', x, y + 8, { width: anchoUtil });
    }
  }

  const total = doc.bufferedPageRange().count;
  for (let i = 0; i < total; i++) {
    doc.switchToPage(i);
    doc.font('Helvetica').fontSize(8).fillColor('#8B92A0')
      .text(`Página ${i + 1} de ${total}`, x, altoPagina - 30, { width: anchoUtil, align: 'center', lineBreak: false });
  }
  doc.end();
}));

export default router;
