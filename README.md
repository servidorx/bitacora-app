# Bitácora para Dos — prototipo local

Primer corte real de la app: cuentas con login, datos separados por hogar
(cada cuenta nueva arranca vacía y aislada de las demás) y el mismo diseño
que ya viste en la maqueta, pero ahora armado dinámicamente desde una base
de datos en vez de estar escrito a mano en el HTML.

## Cómo correrlo en tu máquina

Necesitás tener [Node.js](https://nodejs.org) 22 o más nuevo instalado
(usa `node:sqlite`, que es experimental y solo existe desde esa versión).

```bash
cd bitacora-app
npm install
npm start
```

Abrís `http://localhost:3000` en el navegador. La primera vez que arranca,
el servidor carga una cuenta de prueba para que no tengas que cargar nada
a mano:

- `lu@demo.local` / `nico@demo.local` — contraseña `demo1234`, los dos
  conviven en el mismo hogar de ejemplo ("Lu & Nico"), con cuentas,
  movimientos, tarjetas, reuniones y recordatorios ya cargados.

También podés tocar "Crear cuenta" y probar el alta de un hogar nuevo
de cero — vas a ver que arranca completamente vacío y separado del de Lu
y Nico (eso es lo que habría que verificar antes de confiar en el
aislamiento entre clientes).

## Qué probar

- Entrar con `lu@demo.local` y con `nico@demo.local` por separado — ambos
  ven el mismo hogar, pero cada movimiento queda etiquetado con quién lo
  cargó (el chip de color).
- Crear una cuenta nueva y confirmar que no ve nada de "Lu & Nico".
- Tocar un recordatorio para marcarlo hecho/pendiente.
- Intentar entrar con una contraseña incorrecta (tiene que rechazarla).
- Mirar el archivo `bitacora.db` que se crea en esta carpeta — es la base
  entera en un solo archivo SQLite, se puede abrir con cualquier visor
  (por ejemplo la extensión "SQLite Viewer" de VS Code, o `sqlite3
  bitacora.db` si lo tenés instalado) para revisar los datos tabla por
  tabla.

Para reiniciar de cero: `rm bitacora.db` y volvés a `npm start` — se
regenera con la cuenta de prueba.

## Cómo está armado

```
bitacora-app/
  server.js      — rutas: login/registro/sesión + API del panel
  db.js          — esquema de la base y el seed de prueba
  public/
    index.html   — pantalla de entrar / crear cuenta
    app.html     — el panel, se arma con JS a partir de lo que
                   devuelve /api/dashboard
    style.css    — los mismos tokens de color y tipografía de la
                   maqueta "Bitácora para Dos"
```

La sesión es una cookie de servidor (`express-session`), y cada hogar
(`households`) tiene sus propias cuentas, movimientos, tarjetas,
reuniones y recordatorios — nada se mezcla entre hogares porque cada
consulta a la base siempre filtra por el `household_id` del usuario que
pidió los datos.

## Lo que falta para que esto sea el producto real

Este prototipo prueba que la idea funciona de punta a punta (login real,
datos separados por cliente, el mismo diseño ahora vivo), pero para
subirlo a producción con clientes pagando faltan cosas que a propósito
dejé afuera de este primer corte:

- ~~**Base de datos de verdad en producción.**~~ Resuelto: en Render usa
  Postgres (`db.js` detecta `DATABASE_URL` y cambia de SQLite a Postgres
  solo).
- ~~**Sesiones persistentes.**~~ Resuelto: en producción las sesiones se
  guardan en la base con `connect-pg-simple`.
- ~~**Cookies seguras.**~~ Resuelto: `cookie.secure` se activa solo
  cuando corre con Postgres (o sea, en producción).
- ~~**Invitar a la pareja de verdad.**~~ Resuelto: ahora hay un botón
  "Unirme con un código" en el panel (abajo del todo de la tarjeta
  principal, si tu hogar todavía es individual). Al unirte, salís
  automáticamente de tu hogar propio anterior para no quedar en dos a
  la vez.
- ~~**Limitar intentos de login.**~~ Resuelto: 8 intentos fallidos por
  email cada 15 minutos, después hay que esperar. Es en memoria del
  proceso (alcanza para una sola instancia, que es lo que hay en el
  plan gratis de Render).
- ~~**Política de privacidad y términos de uso.**~~ Primer borrador
  listo en `/legal.html`, enlazado desde la pantalla de login. **Importante:** tiene un email de contacto de ejemplo
  (`TU-EMAIL-DE-CONTACTO@ejemplo.com`) — hay que cambiarlo por uno real
  antes de mostrárselo a nadie. No lo revisó un abogado, es un punto de
  partida honesto, no asesoramiento legal.
- **Recuperar contraseña y verificar el email.** Todavía no existen —
  las dos necesitan poder mandar emails de verdad (un proveedor tipo
  Resend, Postmark o SendGrid), que es una cuenta nueva que hay que
  crear y decidir, parecido a como hicimos con Kapso para WhatsApp.

Nada de esto cambia el diseño ni la estructura de datos — son capas que
se agregan arriba de lo que ya está funcionando acá.

## Cargar movimientos por WhatsApp (Kapso)

Cada usuario puede vincular su WhatsApp desde el panel (botón "Generar
código" en la tarjeta de arriba) y a partir de ahí cargar gastos/ingresos
mandando un mensaje de texto libre, por ejemplo "Gasté 5000 en nafta" o
"Cobré el sueldo 450000". El bot interpreta el mensaje con reglas simples
(`wsp-parser.js`: busca un monto, adivina si es gasto o ingreso, y le
asigna una categoría por palabras clave) — no usa IA todavía, así que a
veces va a necesitar que el mensaje sea medio explícito.

Para activarlo hace falta una cuenta en [Kapso](https://kapso.com) (son
Business Partner oficial de WhatsApp, usan la Cloud API de Meta — no hay
riesgo de que baneen el número) con tu propio SIM verificado, y cargar
tres variables de entorno en Render:

- `KAPSO_API_KEY` — la API key de tu cuenta de Kapso.
- `KAPSO_PHONE_NUMBER_ID` — el ID del número que verificaste en Kapso.
- `KAPSO_WEBHOOK_SECRET` — un secreto que vos elegís (cualquier texto
  largo al azar) y que tenés que cargar **dos veces**: acá como variable
  de entorno, y en Kapso al registrar el webhook (`secret_key`).

El webhook que hay que apuntar en Kapso es
`https://TU-APP.onrender.com/api/whatsapp/webhook`, evento
`whatsapp.message.received`. Mientras esas tres variables no estén
cargadas, el panel simplemente no muestra la opción de WhatsApp (no
rompe nada).
