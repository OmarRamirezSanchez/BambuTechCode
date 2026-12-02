# BambuTechCode con RAD

La entrada autenticada exige una cuenta activa de RAD antes de servir la interfaz, las APIs, los eventos o los WebSockets. La persona inicia sesión con su cuenta corporativa de Google en la página de BambuTechCode. La página usa el mismo proyecto de Firebase que RAD, y RAD canjea el token de Google por la sesión de la persona registrada (`POST /auth/login`). No se usa otro proveedor de identidad.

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
$env:RAD_FIREBASE_CONFIG='{"apiKey":"…","authDomain":"bambumobilerad.firebaseapp.com","projectId":"bambumobilerad"}'
$env:RAD_CODE_DATA='C:\Users\reckn\Documents\GitHub\RAD\.local\bambutechcode-governance'
$env:RAD_CODE_VITE='http://127.0.0.1:4445'
bun run dev:rad
```

Abre **http://localhost:4332** y pulsa **Continuar con Google**. La página obtiene el token de Google en una ventana emergente de Firebase y cierra esa sesión de Firebase. El gateway canjea el token en RAD, con un desafío de un solo uso ligado a una cookie.

- **Cuentas aceptadas.** Una cuenta que RAD no reconoce recibe `NOT_A_MEMBER`.
- **Tokens.** Los tokens no viajan en URLs, no se guardan en el navegador de BambuTechCode y no aparecen en logs.
- **Renovación.** El gateway renueva el token de acceso con el refresh token de RAD.
- **Cookie.** Es HttpOnly y SameSite=Strict; en HTTPS también es Secure.

`RAD_FIREBASE_CONFIG` es la configuración web pública del proyecto de Firebase de RAD, la misma que usa el frontend de RAD. `RAD_API_URL` es opcional: por defecto es `RAD_USAGE_API` sin `/projects/usage`. Firebase admite `localhost` como dominio autorizado. Un despliegue HTTPS requiere agregar su dominio a los dominios autorizados del proyecto de Firebase.

**Ajustes → RAD session** muestra quién inició sesión, el ambiente de RAD, el estado de BambuIAFrameWork y el historial pendiente, y permite cerrar la sesión. El menú RAD de la esquina ofrece lo mismo de forma abreviada. Un estado de sincronización pendiente indica que todavía hay información por enviar. Cada cuenta y ambiente utiliza una base de conversaciones y configuración separada. Las conversaciones antiguas del modo sin autenticación no se importan ni se atribuyen automáticamente.

## Modelos a través de BambuIAFrameWork

Con `BAMBU_IA_ORIGIN` definido, todo el consumo de modelos del runtime gobernado pasa por BambuIAFrameWork (proyecto `BambuTechIAFramework` del espacio de trabajo). Agrega la variable en la segunda terminal antes de `bun run dev:rad`:

```powershell
$env:BAMBU_IA_ORIGIN='http://127.0.0.1:8080'
```

Fuera de localhost la URL debe ser HTTPS. Si el gateway web tiene configuradas ambas variables, `RAD_AI_API` selecciona el espacio de trabajo de RAD como origen de los modelos. La aplicación de escritorio usa `BAMBU_IA_ORIGIN`.

- **Inicio de sesión.** El gateway cambia el token de RAD por una consola del Framework (`/auth/exchange`) y la guarda en el runtime de la persona como credencial OAuth de la integración `bambu-ia`. El token de RAD no sale del gateway.
- **Renovación.** El plugin `bambu-ia` del core (`packages/core/src/plugin/provider/bambu-ia.ts`) renueva el token corto con el refresh token. Si el Framework rechaza la renovación, la integración pide volver a iniciar sesión con RAD.
- **Modelos y políticas.** El plugin descarga `/v1/config` al arrancar y cada minuto. Solo queda disponible el proveedor `bambu-ia`, con los modelos que RAD habilitó para la persona, y se aplican las reglas del arnés (`tool.use`, `integration.use`). El runtime también trae fija la política `provider.use` que niega cualquier otro proveedor, así que ningún proveedor local queda habilitado aunque el Framework no responda al arrancar.
- **Sesiones de trabajo.** Cada llamada al modelo lleva `x-bambu-session` con el ID de la sesión de BambuTechCode; el Framework agrupa el consumo y el historial con ese ID.
- **Cierre de sesión.** Al cerrar la última sesión de RAD de la persona, el gateway cierra la consola en el Framework (`/auth/logout`) y borra la credencial del runtime.
- **Estado.** `GET /api/experimental/rad/me` incluye `framework`: `disabled`, `connecting`, `connected` o `unavailable`. Si el intercambio falla, se reintenta en la siguiente solicitud, después de 30 segundos.

La sesión renovable dura como máximo `REFRESH_TTL_SECONDS` del Framework (12 h por defecto), más que las 8 h de la cookie del gateway. Una baja en RAD solo corta el acceso al instante si RAD Backend avisa al Framework (`/auth/revoke`).

Los modelos se habilitan, se asignan por rol o persona y se auditan en RAD, en **Gobernanza IA → Modelos IA** y **Consumo IA**. Para probar todo en local sin Dev ni AWS (RAD local, Framework con Bedrock simulado y esta entrada), ver `docs/E2E_GOBERNANZA_IA_LOCAL.md` en el espacio de trabajo de RAD.

## Aplicación de escritorio

Una compilación de escritorio es gobernada cuando se compila con `RAD_WEB_ORIGIN`, `RAD_USAGE_API` y `RAD_FIREBASE_CONFIG`, más `BAMBU_IA_ORIGIN` y opcionalmente `RAD_API_URL`. Sin esas variables, la aplicación funciona como antes.

- **Inicio de sesión.** Al abrir, la aplicación sirve su página de inicio de sesión en `http://localhost:<puerto>` y la abre en el navegador del sistema, porque Google no permite iniciar sesión dentro de aplicaciones embebidas. El proceso principal canjea el token de Google en RAD.
- **Sesión guardada.** Se guarda cifrada con el almacén de credenciales del sistema operativo (`safeStorage`).
- **Servicio por cuenta.** La aplicación no usa el servicio local compartido con la CLI y la TUI. Inicia `opencode-cli rad` para la cuenta, con historial y configuración propios en `<userData>/rad`. Ese proceso recibe la sesión por stdin (las herramientas no la heredan), enlaza BambuIAFrameWork, sincroniza el historial con RAD y renueva el token.
- **Cierre de sesión.** Desde **Ajustes → RAD session** se copian los pendientes, se cierra la consola del Framework y la aplicación vuelve a la página de inicio de sesión.

## Solo BambuIAFrameWork

La política `provider.use` también quita del registro de integraciones los proveedores denegados. Con la política del runtime gobernado (`*` denegado y `bambu-ia` permitido), ni Ajustes, ni el diálogo para conectar proveedores, ni el selector de modelos muestran otros proveedores. Los servidores MCP siguen la política `integration.use`. Una integración que entrega un documento de configuración cargado conserva su lugar.

## Historial

El backend central conserva mensajes visibles de usuario/asistente, sesiones, categorías, proyectos asociados, accesos y metadatos de herramientas MCP. La categoría inicial se calcula con reglas conservadoras y puede corregirse en RAD. La asociación a un proyecto también se puede realizar desde el detalle de la sesión en Gobernanza.

Los cambios se capturan en el servidor mediante eventos, aunque se cierre la pestaña. La cola local conserva identificadores pendientes y hashes; reintenta al recuperar conexión. Si RAD rechaza también el refresh token, se requiere iniciar sesión de nuevo para continuar sincronizando. El cierre de sesión revoca la cookie y cierra conexiones activas; no borra el historial central.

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

Desde `packages/core`:

```powershell
bun test test/plugin/provider-bambu-ia.test.ts
```

La prueba del gateway abre runtimes reales con bases temporales y demuestra que una cuenta no puede leer sesiones de otra. Con un Framework simulado, también comprueba el intercambio al iniciar sesión, que el runtime solo ofrezca `bambu-ia`, que el token de RAD no llegue al runtime y el cierre de la consola al salir. La prueba del plugin cubre la renovación del token, la recarga cada minuto, el encabezado de sesión y el aviso para volver a iniciar sesión.

Con un RAD y un Gateway de IA simulados, la prueba del gateway comprueba que cada cuenta ve solo los modelos de su espacio, que un paso del modelo llega con el token del usuario, que un cambio de revisión se refleja sin reiniciar, que una cuenta sin espacio queda sin modelos y que el relay rechaza llaves desconocidas y sesiones cerradas. Otra prueba del gateway comprueba que una sesión bloqueada en el espacio no acepta mensajes mientras otra sesión de la misma cuenta sí, que el Gateway de IA recibe `x-opencode-session-id`, que un `403` con `X-RAD-Blocked-Session` bloquea la sesión sin esperar la actualización periódica, y que el aviso y la solicitud de revisión llegan a RAD con el token del usuario. La prueba del espacio de trabajo también instala skills desde un RAD simulado y comprueba que se reemplazan completos al cambiar de versión, que una ruta que sale de la carpeta rechaza la versión, que una descarga fallida conserva lo instalado y que se eliminan los que ya no se asignan; la prueba del gateway comprueba en el runtime real que el skill de RAD y los incluidos están disponibles y que los skills del proyecto, incluidos dos con el mismo `id` que el de RAD, no. En `packages/core`, `bun run script/test.ts test/config/plugin-source.test.ts` comprueba que con `managed_plugins` solo cargan los plugins del documento administrado. La prueba de sincronización comprueba reintentos, eventos concurrentes, exclusión de razonamiento interno y que cada llamada a herramienta se envía una vez con su resumen y otra cuando cambia su estado.

En Windows, Git puede materializar `packages/app/src/custom-elements.d.ts` como texto en lugar del enlace a `packages/ui/src/custom-elements.d.ts`. Eso impide el typecheck del frontend. Para verificar localmente sin cambiar el enlace versionado, se puede materializar temporalmente el destino durante el check y restaurar los bytes originales después. No sustituir el enlace por otro archivo en un commit.
