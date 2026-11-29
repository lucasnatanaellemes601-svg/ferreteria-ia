# Pruebas de ventas, faltantes y atribución

Estas pruebas son manuales. Ejecutarlas en producción agrega actividad al día; escribí **PRUEBA** en
la frase para reconocerla y, al terminar, usá **Corregir venta** desde la cuenta administradora para
quitar las ventas de prueba de los totales. La corrección conserva una entrada de auditoría.

Antes de empezar, iniciá sesión con la cuenta del vendedor que hará la prueba. La actividad se atribuye
a esa cuenta. El administrador ve el resumen del equipo; cada vendedor ve sus propios registros.

## Diálogos sugeridos

1. **Charla sin intención comercial** — con el modo inteligente activo, decí: “Hola, buen día. ¿Cómo
   estás? Qué calor hace hoy”. Debe omitir el tramo y no enviar nada a Gemini.
2. **Consulta sin compra** — “Hola, ¿tenés abrazadera de banda de 9 milímetros, medida 23 a 35? Solo
   quiero saber si hay”. Debe quedar como consulta/disponibilidad, sin sumar importe.
3. **Venta disponible** — “Buenas, esto es una prueba. Me llevo dos abrazaderas de banda de 9 mm,
   medida 23 a 35”. Debe crear una posible venta pendiente. Al confirmar, ingresá el precio final cobrado
   por unidad; el tablero suma cantidad × precio final.
4. **Faltante sin venta** — “Buenas, esto es una prueba. Busco abrazadera de banda de 9 mm, medida 16 a
   27. Si no queda, anotámela como faltante; hoy no llevo otra”. Debe quedar como faltante confirmado
   después de que el vendedor lo confirme, sin generar venta.
5. **Faltante con sustitución aceptada** — “Necesitaba abrazadera 16 a 27; si no te queda, dame dos de
   23 a 35. Perfecto, me llevo esas dos”. Revisá que el original quede como faltante y solo el sustituto
   aceptado se confirme como venta.
6. **Alternativa rechazada** — “Buscaba la medida 16 a 27. Si no hay, no llevo otra; dejalo anotado”.
   Debe contar como atención con faltante, no como venta.
7. **Pedido de presupuesto** — “¿Me armás un presupuesto de dos abrazaderas 23 a 35 y una de 16 a 27?
   No confirmo la compra todavía”. Debe crear presupuesto/consulta, no sumar ventas.
8. **Varias líneas** — “Es una prueba: me llevo dos abrazaderas 23 a 35 y consulto por una 16 a 27”.
   Revisá cada renglón por separado: la venta y la consulta/faltante no se mezclan.
9. **Corrección de dictado** — “No era una, eran tres abrazaderas 23 a 35”. Revisá que la cantidad
   propuesta sea tres antes de confirmar. El registro nunca debe cerrarse como venta automáticamente.
10. **Dos vendedores** — hacé una actividad de prueba con el usuario A, cerrá sesión y repetí con el
    usuario B. En la cuenta administradora deben aparecer atribuidas a cada uno; el vendedor B no debe
    ver los registros de A.

## Verificaciones de aceptación

- Una frase social sin producto/acción comercial no crea actividad ni consume una llamada de Gemini.
- Cada producto queda como pendiente hasta una acción manual; una frase de voz por sí sola no cierra
  una venta ni modifica existencias.
- El importe de venta se calcula con el precio final informado al confirmar, no con el precio de lista
  como si fuera necesariamente el cobrado. El precio de catálogo solo se ofrece como referencia.
- Repetir una confirmación por doble clic o reintento de red no debe duplicar el importe.
- El panel del administrador separa importe, atenciones con venta y faltantes confirmados por vendedor.
- Un precio ausente en ventas anteriores se muestra como pendiente de completar; nunca se inventa desde
  el catálogo.
- Si se corrige una venta de prueba, deja de sumar en el día y queda registrada en la auditoría.
- En ningún caso estas pruebas descuentan stock o escriben en Gestión.

## Productos para probar

En la captura de importación anterior aparecían los códigos 633 (abrazadera banda 9 mm, 23–35; 11
unidades) y 634 (30–45; 15 unidades) con existencias, y el 632 (16–27) sin stock. Son datos de una
exportación del 26/11/2026: verificá el estado actual del catálogo antes de considerar la prueba como
una comprobación real del stock.

## Alcance de la voz

El modo inteligente transcribe con el servicio de voz del navegador, filtra texto comercial y puede
interpretar productos. No identifica biométricamente a la persona que habló. La cuenta de sesión es la
atribución fiable de vendedor. La voz del cliente y del vendedor puede mezclarse en una misma
transcripción; por eso cada venta y faltante requiere revisión del personal.
# Pruebas del piloto de identificación por voz

La identificación por voz es voluntaria y no reemplaza iniciar sesión ni confirmar manualmente las ventas.
Cada empleado enrola su propia voz desde su cuenta; no grabar a clientes ni a terceros para esta prueba.

1. Con un usuario autenticado, aceptar el consentimiento y enrolar tres frases. Confirmar que la app muestra el estado enrolado y que no se generó ni descargó ningún archivo de audio.
2. Identificar a una persona enrolada diciendo la frase de prueba en un lugar tranquilo. Verificar la propuesta y pulsar **Confirmar a este vendedor**.
3. Registrar una consulta, un faltante y una venta de prueba. Como administrador, revisar que las atenciones nuevas muestren la atribución confirmada por voz y que el importe de venta siga requiriendo confirmación humana.
4. Pulsar **Quitar vendedor activo**; crear otra actividad y comprobar que queda atribuida solo a la cuenta que la cargó.
5. Rechazar una coincidencia y probar con una persona no enrolada. En ambos casos, la app debe abstenerse y ofrecer la atribución manual.
6. Revocar el consentimiento de un vendedor. Verificar que su plantilla deja de estar disponible, pero que puede seguir usando la aplicación sin biometría.
7. Repetir con ruido normal del mostrador, varios micrófonos y voces distintas. Registrar falsos positivos y rechazos; ajustar el umbral antes de usar los totales para decisiones de personal.
