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

## Pruebas

Desde `packages/server`:

```powershell
bun typecheck
bun test test/rad-sync.test.ts test/rad-gateway.test.ts test/rad-workspace.test.ts
```

La prueba del gateway abre runtimes reales con bases temporales y demuestra que una cuenta no puede leer sesiones de otra. También comprueba con un RAD y un Gateway de IA simulados que cada cuenta ve solo los modelos de su espacio, que un paso del modelo llega con el token del usuario, que un cambio de revisión se refleja sin reiniciar, que una cuenta sin espacio queda sin modelos y que el relay rechaza llaves desconocidas y sesiones cerradas. La prueba de sincronización comprueba reintentos, eventos concurrentes y exclusión de razonamiento interno. El procedimiento no utiliza cuentas ni conversaciones reales.

En Windows, Git puede materializar `packages/app/src/custom-elements.d.ts` como texto en lugar del enlace a `packages/ui/src/custom-elements.d.ts`. Eso impide el typecheck del frontend. Para verificar localmente sin cambiar el enlace versionado, se puede materializar temporalmente el destino durante el check y restaurar los bytes originales después. No sustituir el enlace por otro archivo en un commit.
