# JJ Healthy Food — integración de Stripe Checkout

## Qué cambia
- Se usa Stripe Checkout alojado por Stripe, en USD, para tarjeta, con pago único.
- El total se recalcula en el servidor y se aplican los precios, extras y descuentos del catálogo.
- Se reserva el cupo temporalmente (31 minutos). Solo después de verificar un pago real se crea el pedido y sus comidas, de forma atómica. El mismo evento no crea dos pedidos.
- En el panel de pedidos aparece **Pagado con Stripe**; el precio pagado queda bloqueado.
- La página original y el flujo de WhatsApp permanecen disponibles mientras Stripe esté desactivado.
- No se incluyen credenciales ni se publica ningún cambio.

## Instalación (primero en un entorno de prueba)
1. Comparar esta copia con la rama actualmente desplegada de JJHealthyFood. Integrar los cambios sin reemplazar cambios más recientes de producción.
2. Ejecutar `npm ci`. Aplicar la nueva migración `supabase/migrations/20261229060000_stripe_checkout.sql` en una base de datos de desarrollo/staging que tenga las migraciones anteriores. Hacer copia de seguridad y comprobar el esquema real antes de aplicar en producción.
3. En Stripe, habilitar el modo de prueba y obtener las credenciales de prueba.
4. En Variables de entorno de Vercel (o un archivo local `.env.local` que NO se sube a Git), mantener las variables originales de Supabase y agregar:

| Variable | Valor |
|---|---|
| `STRIPE_CHECKOUT_ENABLED` | `false` hasta completar la configuración; luego `true` |
| `STRIPE_SECRET_KEY` | Clave secreta de Stripe del modo de prueba (`sk_test_…`) |
| `STRIPE_WEBHOOK_SECRET` | Secreto de firma del endpoint Stripe (`whsec_…`) |
| `SUPABASE_SERVICE_ROLE_KEY` | Clave de servicio del proyecto Supabase asignado al entorno |
| `APP_URL` | URL exacta del despliegue de prueba, con HTTPS |

**No publiques las claves secretas, no las envíes por chat, y nunca les añadas el prefijo NEXT_PUBLIC_.** Las claves de prueba y producción deben mantenerse separadas.

5. En Stripe, registrar un destino webhook de tipo cuenta con la URL de prueba:
   `https://TU-DOMINIO-DE-PRUEBA/api/stripe/webhook`
   Seleccionar `checkout.session.completed`, `checkout.session.async_payment_succeeded` y `checkout.session.expired`. Copiar su secreto de firma al entorno correspondiente.
6. Activar `STRIPE_CHECKOUT_ENABLED=true` y volver a desplegar la aplicación de prueba.

## Pruebas antes de habilitar cobros reales
- Seleccionar una comida con extras, aplicar un descuento y verificar que el importe en Stripe coincide.
- Pagar con una tarjeta de prueba oficial de Stripe; verificar pantalla de confirmación y un solo pedido pagado en el panel.
- Probar devolución/cancelación de Checkout, pago rechazado y expiración. Un checkout no pagado no debe entrar en la lista de pedidos.
- Reenviar el evento completado desde Stripe y verificar que sigue existiendo una sola orden.
- Probar límites de producción, pickup, delivery, impresión y códigos de descuento.
- Revisar impuestos, cargos de delivery, política de reembolso y recibos en Stripe según las reglas del negocio. Este cambio usa exactamente el total actual del catálogo, no agrega impuestos o cargos nuevos. Los reembolsos y disputas se gestionan en Stripe; no se sincronizan automáticamente con el panel.
- Validar que la cuenta de Stripe está habilitada para cobrar y que el destino bancario es correcto antes de pasar al modo real.
- Activar en producción solo después de completar las pruebas, aplicando la migración al proyecto correcto y configurando claves y webhook **de producción**. Para volver temporalmente a WhatsApp, cambiar el indicador a false y redeploy. Mantener el webhook activo para pagos ya iniciados.

## Notas técnicas
- El webhook valida la firma con el SDK oficial. El servidor comprueba sesión, referencia, moneda e importe; la base de datos hace la escritura de pedido y comidas en una transacción idempotente.
- Las reservas pendientes no son órdenes; quedan activas hasta expirar. Si el cliente cancela, el cupo puede seguir reservado hasta la expiración. Un webhook de expiración limpia los datos temporales. Conviene programar una revisión de reservas antiguas sin sesión asociada si hubo fallos de red.
- La migración amplía el límite de porcentaje de la restricción antigua para que sea compatible con los descuentos configurables existentes.
- El SDK quedó fijado en Stripe 18.5.0 para mantener el contrato de API Checkout alojado usado en esta implementación.
- En esta revisión se verificó la compilación de producción de Next.js, los tipos de TypeScript, ESLint (dos avisos preexistentes), firma de evento con datos sintéticos y todas las migraciones en una base PostgreSQL local emulada, incluyendo reserva, importe incorrecto, duplicado y bloqueo de acceso anónimo. No se ha probado contra cuentas Stripe/Supabase reales.
