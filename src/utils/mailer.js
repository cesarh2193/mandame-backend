import nodemailer from 'nodemailer';
import { env } from '../config/env.js';

let transporter = null;
// Con usuario pero sin contraseña (ej. falta pegar la contraseña de
// aplicación de Gmail) no se arma el envío: los correos quedan simulados
// en vez de fallar al autorizar cierres o al invitar usuarios.
const faltaClaveSmtp = env.smtp.user && !env.smtp.password;
if (env.smtp.host && faltaClaveSmtp) {
  console.warn('SMTP configurado sin SMTP_PASSWORD: los correos no se van a enviar hasta completarlo en .env.');
}
if (env.smtp.host && !faltaClaveSmtp) {
  transporter = nodemailer.createTransport({
    host: env.smtp.host,
    port: env.smtp.port,
    secure: env.smtp.port === 465,
    auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.password } : undefined
  });
}

/**
 * Envía el resumen de cierre a un gerente. Si no hay SMTP
 * configurado (.env vacío en SMTP_HOST), no falla: solo lo
 * imprime en consola, para poder probar todo el flujo de
 * autorización en desarrollo sin tener un correo real conectado.
 */
export async function enviarResumenGerente({ para, sucursalNombre, fecha, resumen }) {
  const asunto = `Resumen de cierre — ${sucursalNombre} — ${fecha}`;
  const cuerpo = `
    <p>Se autorizó el cierre del día en <strong>${sucursalNombre}</strong>.</p>
    <ul>
      <li>Motoristas planificados: ${resumen.motoristasPlan}</li>
      <li>Motoristas que llegaron: ${resumen.motoristasAsistieron}</li>
      <li>Entregas totales: ${resumen.entregasTotal}</li>
      <li>% de cumplimiento: ${resumen.porcentaje}%</li>
    </ul>
    <p style="color:#8B92A0;font-size:12px;">Mandame — correo automático, no responder.</p>
  `;

  if (!transporter) {
    console.log('[correo simulado — configura SMTP_HOST en .env para enviarlo de verdad]');
    console.log(`Para: ${para}\nAsunto: ${asunto}\n${cuerpo.replace(/<[^>]+>/g, '')}`);
    return { simulado: true };
  }

  await transporter.sendMail({
    from: env.smtp.from,
    to: para,
    subject: asunto,
    html: cuerpo
  });
  return { simulado: false };
}

/**
 * Envía a un Gerente el PDF con el listado de motoristas (entrada,
 * salida, tiempo trabajado y repartos) cuando ya no queda nadie en
 * turno en su CAD ese día — un correo aparte del resumen de arriba.
 */
export async function enviarCierreCadPDF({ para, sucursalNombre, fecha, pdfBuffer }) {
  const asunto = `Cierre del día — ${sucursalNombre} — ${fecha}`;
  const cuerpo = `
    <p>Ya se cerraron todos los turnos del día en <strong>${sucursalNombre}</strong>.</p>
    <p>Se adjunta el listado de motoristas con hora de ingreso, salida, tiempo trabajado y repartos.</p>
    <p style="color:#8B92A0;font-size:12px;">Mandame — correo automático, no responder.</p>
  `;

  if (!transporter) {
    console.log('[correo simulado — configura SMTP_HOST en .env para enviarlo de verdad]');
    console.log(`Para: ${para}\nAsunto: ${asunto}\n${cuerpo.replace(/<[^>]+>/g, '')}\n[PDF adjunto: cierre-cad-${fecha}.pdf]`);
    return { simulado: true };
  }

  await transporter.sendMail({
    from: env.smtp.from,
    to: para,
    subject: asunto,
    html: cuerpo,
    attachments: [{ filename: `cierre-cad-${fecha}.pdf`, content: pdfBuffer }]
  });
  return { simulado: false };
}

/** true si hay un servidor de correo configurado en el .env */
export function correoConfigurado() {
  return !!transporter;
}

/**
 * Envío genérico. Sin SMTP configurado no falla: devuelve
 * { enviado: false } para que quien llama ofrezca otra vía.
 */
export async function enviarCorreo({ para, asunto, html, adjuntos }) {
  if (!transporter) {
    console.log('[correo simulado — configura SMTP_HOST en .env para enviarlo de verdad]');
    console.log(`Para: ${para}\nAsunto: ${asunto}`);
    return { enviado: false };
  }
  await transporter.sendMail({ from: env.smtp.from, to: para, subject: asunto, html, attachments: adjuntos });
  return { enviado: true };
}

function escaparHtml(texto) {
  return String(texto ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Correo con el link para activar la cuenta o restablecer la contraseña. */
export function plantillaLinkClave({ nombre, usuario, link, tipo, vigencia }) {
  const esActivacion = tipo === 'activar';
  const asunto = esActivacion ? 'Activa tu cuenta de Mandame' : 'Restablece tu contraseña de Mandame';
  const intro = esActivacion
    ? 'Se creó tu cuenta en Mandame. Para empezar a usarla, elige tu contraseña con el botón de abajo.'
    : 'Recibimos una solicitud para cambiar la contraseña de tu cuenta. Si no fuiste tú, ignora este correo: tu contraseña actual sigue funcionando.';
  const horas = String(vigencia).replace('h', '');
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;color:#1F2430;">
      <p>Hola ${escaparHtml(nombre)},</p>
      <p>${intro}</p>
      <p>Tu usuario es: <strong>${escaparHtml(usuario)}</strong></p>
      <p style="margin:24px 0;">
        <a href="${escaparHtml(link)}" style="background:#E4572E;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold;">
          ${esActivacion ? 'Elegir mi contraseña' : 'Cambiar mi contraseña'}
        </a>
      </p>
      <p style="font-size:13px;color:#5B6170;">El link vence en ${escaparHtml(horas)} ${horas === '1' ? 'hora' : 'horas'} y sirve una sola vez.</p>
      <p style="color:#8B92A0;font-size:12px;">Mandame — correo automático, no responder.</p>
    </div>
  `;
  return { asunto, html };
}
