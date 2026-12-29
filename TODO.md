# TODO de GrafanaNav

El agente decide qué investigar y cómo interpretar los resultados. El MCP facilita el descubrimiento progresivo y devuelve evidencias verificables. Las tareas marcadas están implementadas y documentadas en el [README](README.md).

## Prioridad alta

### [x] Comparaciones temporales

Comparar una métrica con periodos anteriores para distinguir un pico puntual de un patrón habitual. Añadir `compare: ["1d", "7d"]` a las consultas de métricas de `prom_query`, `loki_query` y `grafana_panel`. Cada desplazamiento se aplica al intervalo original.

- Fijar una sola referencia de tiempo con `src/time.js`. Mantener duración, filtros y resolución. Reutilizar la ejecución actual y el formato de `src/series.js` para cada ventana.
- Conservar `compact` por defecto y admitir `summary` para comparar medias, máximos, percentiles y dispersión con poco contexto. Identificar cada ventana por sus fechas absolutas y cada serie por sus etiquetas.
- **Verificación.** Comparar cada ventana con una llamada independiente a las mismas horas. Probar series ausentes y fallos parciales sin convertirlos en ceros. Sin `compare`, preservar la respuesta actual.

### [x] Descubrimiento de variables de dashboards

Permitir que el agente reproduzca la selección de los desplegables de Grafana aunque solo conozca el UID del dashboard.

- En `grafana_dashboards`, usar `variables: true` para listar nombres, tipos, valores actuales, dependencias y opciones de selección múltiple o de todos los valores. Evitar cargar todos los desplegables de golpe.
- Con `variable: "pod"` y `vars`, resolver únicamente las opciones solicitadas según los filtros previos y el rango temporal. Reutilizar `src/variables.js` y distinguir las variables del dashboard, la pestaña y la fila.
- **Verificación.** Contrastar dos selecciones encadenadas con Grafana y usar el resultado en `grafana_panel`. Si una variable no se puede resolver, identificarla sin ampliar el filtro.

### [x] Anotaciones ya configuradas en Inditex

Añadir a `grafana_dashboards` la opción `annotations: true` para consultar eventos del dashboard durante el intervalo investigado. Limitar el alcance a las configuraciones habilitadas que ya existen en Inditex.

- En los dashboards revisados se observaron anotaciones nativas de Grafana y anotaciones de Prometheus con la expresión en `expr` o `target.expr`. Entre ellas hay marcadores de despliegues, eventos críticos, profiling y cambios de estado o configuración.
- Leer la definición guardada en cada dashboard. Respetar su rango, variables, filtros de panel, plantillas y configuración temporal. Distinguir una consulta deshabilitada de un control oculto.
- Devolver hora, título, origen y panel cuando corresponda. No crear anotaciones, integrar fuentes adicionales ni inferir eventos a partir de picos.
- **Verificación.** Comparar los marcadores con los visibles en Grafana para los mismos filtros. Comprobar por separado las anotaciones nativas y las generadas por Prometheus, incluido un intervalo sin eventos.

### [x] Descubrimiento de alertas con `grafana_alerts`

Crear una herramienta independiente de solo lectura para conocer las condiciones de alerta definidas por los equipos y relacionarlas con una investigación.

- Listar alertas activas y pendientes con estado, etiquetas, regla e inicio del estado. Permitir filtrar y paginar antes de pedir detalles.
- Consultar por separado las reglas configuradas, incluidas las que no están disparadas. Mostrar consultas, condiciones, umbrales, duración requerida e intervalo de evaluación cuando estén disponibles.
- Consultar el historial de cambios de estado por rango temporal si la instalación y los permisos lo permiten. Incluir referencias al dashboard y al panel cuando existan.
- Excluir cambios de reglas, silenciamientos y acciones sobre alertas.
- **Verificación.** Contrastar una regla y sus instancias con Grafana. Distinguir entre ausencia de alertas, falta de permisos e historial no disponible.

## Prioridad baja

### [x] Correlación con trazas distribuidas

Seguir una petición desde una métrica anómala hasta sus logs y, a partir del `traceId`, localizar los servicios y operaciones que concentran la latencia o los errores.

- Usar `grafana_trace` con el `traceId` de Loki. Reutilizar el envío de consultas de `grafana_query` para leer una traza de Tempo sin cargar en el contexto todos los spans. Pasar `spanId` para consultar un detalle.
- Devolver un resumen por servicio y operación con duración, estado y referencias para ampliar solo los spans relevantes.
- **Verificación.** Seguir un identificador real desde Loki hasta la traza y contrastar tiempos y relaciones padre-hijo con Grafana. Señalar trazas parciales o ausentes.

### [x] Agrupación predeterminada de patrones de logs en Loki

Agrupar **por defecto** los mensajes repetidos en `loki_query` y en los paneles de logs de `grafana_panel`. Permitir `groupPatterns: false` para recuperar la salida actual línea a línea. Las consultas métricas de LogQL mantienen su formato.

- El endpoint nativo de patrones devolvió HTTP 404 en la instalación probada. Agrupar localmente las líneas de la página tras aplicar filtros, intervalo y límite, sin consultas adicionales. Mantener separadas las líneas de más de 100.000 caracteres y avisar. Con `extract`, procesar cada línea por separado.
- Mostrar patrón, frecuencia, primera y última aparición y una línea representativa cuando estén disponibles. Indicar si el recuento cubre todo el intervalo o solo una muestra limitada.
- **Verificación.** Probar mensajes repetidos con identificadores variables, errores poco frecuentes y respuestas parciales. Comprobar que desactivar la agrupación conserva orden, límites, extracción y truncamiento de la salida actual.
