# BambuTechCode con RAD

La entrada autenticada exige una cuenta activa de RAD antes de servir la interfaz, las APIs, los eventos o los WebSockets. Usa el inicio de sesión existente de RAD; no necesita otro proveedor de identidad.

## Inicio local

La API de uso de RAD debe estar disponible y tener aplicada la migración `20261101050000_governance_usage`. Consulta `RAD_Backend/scripts/usage/README.md` en el espacio de trabajo.

En una terminal, desde BambuTechCode:

```powershell
$env:VITE_RAD_GOVERNANCE='true'
bun run --cwd packages/app dev -- --host 127.0.0.1 --port 4445 --strictPort
```

En otra terminal:

```powershell
$env:RAD_CODE_ORIGIN='http://localhost:4332'
$env:RAD_WEB_ORIGIN='http://localhost:4318'
$env:RAD_USAGE_API='http://127.0.0.1:4324/api/projects/usage'
$env:RAD_CODE_DATA='C:\Users\reckn\Documents\GitHub\RAD\.local\bambutechcode-governance'
$env:RAD_CODE_VITE='http://127.0.0.1:4445'
bun run dev:rad
```

Abre **http://localhost:4332** y pulsa **Iniciar sesión con RAD**. La autorización vuelve mediante `postMessage` con origen y ventana comprobados y un desafío de un solo uso ligado a una cookie. El JWT no viaja en URLs, no se guarda en el navegador de BambuTechCode y no aparece en logs. La cookie de aplicación es HttpOnly y SameSite=Strict; en HTTPS también es Secure.

La configuración local de RAD permite expresamente localhost y 127.0.0.1 en el puerto 4332. Usa el mismo hostname del origen configurado. Un despliegue HTTPS requiere autorizar su origen exacto en RAD.

El menú RAD muestra la cuenta, acceso al historial y cierre de sesión. Un estado de sincronización pendiente indica que todavía hay información por enviar. Cada cuenta y ambiente utiliza una base de conversaciones y configuración separada. Las conversaciones antiguas del modo sin autenticación no se importan ni se atribuyen automáticamente.

## Historial

El backend central conserva mensajes visibles de usuario/asistente, sesiones, categorías, proyectos asociados, accesos y metadatos de herramientas MCP. La categoría inicial se calcula con reglas conservadoras y puede corregirse en RAD. La asociación a un proyecto también se puede realizar desde el detalle de la sesión en Gobernanza.

Los cambios se capturan en el servidor mediante eventos, aunque se cierre la pestaña. La cola local conserva identificadores pendientes y hashes; reintenta al recuperar conexión. Si la credencial RAD vence, se requiere iniciar sesión de nuevo para continuar sincronizando. El cierre de sesión revoca la cookie y cierra conexiones activas; no borra el historial central.

La entrada está pensada para la aplicación web local. Las herramientas de desarrollo y CLI originales siguen existiendo; para uso gobernado deben conectarse a una entrada autorizada. No publicar el Vite de desarrollo ni los puertos de los runtimes internos.

## Estructura de la sesión de trabajo

Cada runtime gobernado arranca con `experimental.session_brief` activo. Al primer prompt de una sesión nueva, y al primero después de que el usuario compacte una sesión, el servidor evalúa el texto contra la estructura requerida y registra el resultado como un mensaje sintético visible para el modelo y en la transcripción:

```markdown
## Objetivo :

## Descripción :

## Contexto :

## Criterios de Aceptación :
```

Mientras falte una sección, o solo contenga el comentario de plantilla, la sesión queda cerrada: cada paso corre con las herramientas desactivadas y el modelo solo indica qué reforzar, sugiere un prompt completo con esa estructura o conduce una entrevista breve que termina en un prompt para que el usuario lo envíe. Las secciones pueden llegar en varios mensajes. La compuerta no se puede omitir desde el chat; se abre únicamente cuando los mensajes del usuario reúnen las cuatro secciones, y entonces el modelo verifica que sean suficientes y continúa. Las sesiones que ya tenían respuestas antes de activar la regla, las compactaciones automáticas y las sesiones de subagentes no se bloquean. La regla vive en `packages/core/src/session/brief.ts`; fuera del runtime gobernado se activa con `"experimental": { "session_brief": true }` en la configuración.

## Modelos de IA gobernados por RAD

Cuando se define `RAD_AI_API`, RAD decide qué modelos puede usar cada cuenta. El valor es la URL base del Gateway de IA de RAD, por ejemplo `https://api.rad.example/rad-ai`; fuera de localhost debe ser HTTPS.

```powershell
$env:RAD_AI_API='http://127.0.0.1:4326/rad-ai'
$env:RAD_CODE_WORKSPACE_REFRESH='60000'
bun run dev:rad
```

Antes de arrancar el runtime de una cuenta, el gateway lee `GET /code/workspace` en la API de uso con el token del usuario. Con la respuesta escribe `opencode.json` en la carpeta administrada de la cuenta (`<datos>/<entorno>/<usuario>/managed`), que el runtime carga como configuración de sistema, la de mayor autoridad:

- Un único proveedor `rad` con los modelos del área del usuario, sus límites y capacidades, y el modelo por defecto.
- Políticas que niegan cualquier otro proveedor, aunque el usuario agregue llaves o configuración propia.

El gateway vuelve a leer el espacio cada `RAD_CODE_WORKSPACE_REFRESH` milisegundos, un minuto por defecto. Solo reescribe el archivo cuando cambia, y entonces el runtime recarga sin reiniciar y el selector se actualiza.

Las llamadas a los modelos salen a un relay del gateway en `127.0.0.1` con una llave aleatoria de la cuenta. El relay acepta la llave mientras la cuenta tenga una sesión abierta de RAD y reenvía a `RAD_AI_API` con el token de RAD del usuario. Ni el token ni las llaves de los proveedores entran al runtime o al navegador. Al cerrar sesión, el relay responde `401`.

Si RAD no responde, se aplica el último espacio recibido, guardado en `workspace.json` fuera de la carpeta administrada. Una cuenta que nunca recibió espacio queda sin proveedores. El menú de RAD muestra el área, el gasto del mes contra el tope y un aviso cuando la última lectura falló. El Gateway de IA de RAD responde `402` cuando se agota el presupuesto; ese error no se reintenta.

Con la función activa, el gateway responde `403` a las rutas que agregarían MCP, clientes MCP externos, fuentes de configuración remotas o actualizaciones de plugins fuera de RAD. Sin `RAD_AI_API`, todo se comporta como antes.

## Políticas de uso y supervisión

RAD evalúa las llamadas a los modelos contra las políticas de uso del área en su Gateway de IA. BambuTechCode manda en cada paso de una sesión `x-opencode-session-id` y, en los subagentes, `x-opencode-parent-session-id`; el relay las reenvía sin cambios.

**Aviso de supervisión.** Cuando el administrador configuró las políticas, `GET /code/workspace` incluye `notice` con el texto y la versión vigentes. Mientras la persona no lo acepte, la aplicación muestra el aviso sin abrir el menú y explica que los modelos no están disponibles hasta aceptarlo; el Gateway de IA rechaza las llamadas con `NOTICE_REQUIRED`. **Accept** llama a `POST /api/experimental/rad/notice { version }`, que el gateway reenvía a `POST /code/notice` con el token del usuario y después vuelve a leer el espacio para que `/me` lo refleje. Una versión que ya no es la vigente responde `409 NOTICE_OUTDATED` y el aviso nuevo aparece en la siguiente lectura.

**Sesiones bloqueadas.** El espacio trae en `blocked` los bloqueos activos de la persona con el id de sesión de BambuTechCode, la política y la fecha. El gateway responde `403 { error: "RAD_SESSION_BLOCKED", policy }` a lo que iniciaría trabajo del modelo en esas sesiones: enviar mensajes, comandos, mensajes sintéticos, comandos de shell, compactar, generar texto con su contexto, activar skills, adelantar entradas en cola y bifurcarlas, porque la bifurcación copiaría la conversación bloqueada. Leer la sesión, interrumpirla y eliminarla siguen funcionando, igual que las demás sesiones de la cuenta. Cuando el Gateway de IA responde `403` con la cabecera `X-RAD-Blocked-Session`, el relay deja pasar la respuesta sin cambios, agrega esa sesión a los bloqueos de la cuenta en ese momento y vuelve a leer el espacio para obtener el registro de RAD, sin esperar la actualización periódica. La sesión muestra el mensaje de RAD como error de política, sin reintentos.

El menú de RAD lista las sesiones bloqueadas con la política y la fecha. **Request review** acepta un mensaje opcional de hasta 500 caracteres y llama a `POST /api/experimental/rad/sessions/:id/review`, que el gateway reenvía a `POST /code/sessions/:id/review`; desde entonces la sesión aparece como **Review requested**. Los textos de la aplicación se agregan en inglés y se traducen aparte. Solo un administrador de RAD libera el bloqueo; al liberarlo, la siguiente lectura del espacio retira la sesión de la lista. Una sesión nueva no hereda el bloqueo.

**Advertencias.** `warnings` trae las advertencias aplicadas de los últimos siete días que no se descartaron, incluidas las de los detectores que ocultaron llaves, tokens o datos personales antes de enviar el mensaje al proveedor. El menú las muestra con la política y la fecha.

Las rutas de aviso y revisión exigen la sesión de RAD y el mismo origen que el resto de la API. Los errores de solicitud de RAD (`400`, `404`, `409`) llegan con el código de RAD; cualquier otro falla como `503 RAD_UNAVAILABLE`, sin el cuerpo de RAD ni el token.

**Actividad de herramientas.** Además de los mensajes y los eventos MCP, la sincronización envía cada llamada a herramienta de los mensajes del asistente a `POST /sessions/:id/tools` con un `eventId` UUID estable, el nombre de la herramienta, el estado (`requested` mientras corre, `succeeded` o `failed`) y la hora. El resumen se arma solo con los argumentos que identifican lo que hizo la llamada (`description`, `command`, `path`, `filePath`, `pattern`, `include`, `url`, `query`, `uri` e `id`), en una línea de hasta 500 caracteres. Nunca incluye contenido de archivos, ediciones, prompts de subagentes ni la salida de la herramienta. Una llamada se envía cuando su entrada está completa y otra vez solo cuando cambia su estado; la cola local guarda el hash de lo enviado y reintenta igual que con los mensajes.

## Skills y plugins por área

RAD asigna a cada área skills de su inventario, con versión publicada, y plugins npm con versión exacta. `GET /code/workspace` los trae en `skills` (`id`, `version`, `name`, `description`, `sha256`) y `plugins` (`package`, `version`, `integrity`, `options`). Un RAD que todavía no los manda equivale a listas vacías. Un `id` de skill fuera de `^[a-z0-9][a-z0-9-]{0,63}$`, un nombre de paquete que no es de npm o una versión que no es exacta (rangos, etiquetas, URLs de Git o rutas locales) invalidan el espacio completo, como un modelo inválido, y se aplica el último espacio guardado.

**Skills.** Cada vez que aplica el espacio, el gateway sincroniza la carpeta `<datos>/<entorno>/<usuario>/skills`, una subcarpeta por skill:

- Un skill cuya versión o `sha256` difiere de lo instalado se descarga de `GET /code/skills/:id/:version` con el token del usuario. Los archivos se escriben en una carpeta oculta y reemplazan la carpeta del skill completa con un `rename`, así que nunca quedan archivos de la versión anterior mezclados.
- Toda ruta debe quedar dentro de la carpeta del skill; una ruta absoluta, con `\` o que sale con `..` rechaza esa versión entera.
- Si la descarga falla o la versión se rechaza, se conserva la versión instalada y se reintenta en la siguiente lectura. Un skill que nunca se instaló no se ofrece.
- Las carpetas de skills que RAD ya no asigna se eliminan. `.installed.json` guarda la versión y la huella de cada skill instalado.

El documento administrado agrega esa carpeta a `skills` y políticas que niegan `integration.use` sobre `skill:*` y lo permiten solo para cada skill de RAD instalado y para el skill de ayuda incluido en el producto, `opencode`. El skill incluido `report` queda negado porque publica diagnósticos en GitHub. Así no cargan skills del proyecto, de la configuración del usuario, de `.agents` ni de URLs. La carpeta está fuera de `managed/` a propósito: el documento administrado es el último que declara fuentes de skills, por lo que un skill del proyecto con el mismo `id` que uno de RAD, ya sea en `.opencode/skills` o en una ruta de `skills` de su `opencode.json`, no lo reemplaza. Una carpeta `managed/skills` se leería antes que esas rutas del proyecto y sí podría ser reemplazada. Un skill del proyecto llamado `opencode` todavía reemplaza al incluido, porque los skills de configuración se registran después de los del producto; cerrarlo requiere un cambio en el núcleo.

**Plugins.** El documento administrado escribe `experimental.managed_plugins: true` y en `plugins` cada paquete como `nombre@versión` con sus `options`. Con esa opción, el runtime carga plugins solo de ese documento y de las carpetas `plugin/` y `plugins/` junto a él; se ignoran los paquetes, las carpetas de plugins y las eliminaciones (`-id`) de la configuración del proyecto y del usuario. Sin espacio también se escribe la opción, así que ningún plugin externo carga. Como `experimental` de un documento reemplaza al de los documentos anteriores, el documento administrado repite `session_brief: true`.

El runtime instala los paquetes con npm sin ejecutar scripts de instalación. npm verifica el paquete descargado contra la integridad que publica el registro, y para una versión exacta en el registro público esa es la misma `integrity` que RAD guardó al dar de alta el plugin. BambuTechCode no compara además la `integrity` de RAD: hacerlo requiere agregar ese campo a la configuración pública de plugins y llevarlo hasta la instalación y la verificación de paquetes ya instalados. Un registro distinto configurado en `.npmrc` del equipo quedaría fuera de esa garantía.

El menú de RAD muestra los skills instalados y los plugins asignados.

## Pruebas

Desde `packages/server`:

```powershell
bun typecheck
bun test test/rad-sync.test.ts test/rad-gateway.test.ts test/rad-workspace.test.ts
```

La prueba del gateway abre runtimes reales con bases temporales y demuestra que una cuenta no puede leer sesiones de otra. También comprueba con un RAD y un Gateway de IA simulados que cada cuenta ve solo los modelos de su espacio, que un paso del modelo llega con el token del usuario, que un cambio de revisión se refleja sin reiniciar, que una cuenta sin espacio queda sin modelos y que el relay rechaza llaves desconocidas y sesiones cerradas. Otra prueba del gateway comprueba que una sesión bloqueada en el espacio no acepta mensajes mientras otra sesión de la misma cuenta sí, que el Gateway de IA recibe `x-opencode-session-id`, que un `403` con `X-RAD-Blocked-Session` bloquea la sesión sin esperar la actualización periódica, y que el aviso y la solicitud de revisión llegan a RAD con el token del usuario. La prueba del espacio de trabajo también instala skills desde un RAD simulado y comprueba que se reemplazan completos al cambiar de versión, que una ruta que sale de la carpeta rechaza la versión, que una descarga fallida conserva lo instalado y que se eliminan los que ya no se asignan; la prueba del gateway comprueba en el runtime real que el skill de RAD y los incluidos están disponibles y que los skills del proyecto, incluidos dos con el mismo `id` que el de RAD, no. En `packages/core`, `bun run script/test.ts test/config/plugin-source.test.ts` comprueba que con `managed_plugins` solo cargan los plugins del documento administrado. La prueba de sincronización comprueba reintentos, eventos concurrentes, exclusión de razonamiento interno y que cada llamada a herramienta se envía una vez con su resumen y otra cuando cambia su estado. El procedimiento no utiliza cuentas ni conversaciones reales.

En Windows, Git puede materializar `packages/app/src/custom-elements.d.ts` como texto en lugar del enlace a `packages/ui/src/custom-elements.d.ts`. Eso impide el typecheck del frontend. Para verificar localmente sin cambiar el enlace versionado, se puede materializar temporalmente el destino durante el check y restaurar los bytes originales después. No sustituir el enlace por otro archivo en un commit.
